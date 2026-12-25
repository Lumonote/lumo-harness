import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const options = { cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, encoding: 'utf8' as const, timeout: 5000, maxBuffer: 4096 }

// Only use Apple's installed developer tools. A missing toolchain is a reason
// to fall back before Git registration, never to launch the installer.
async function interpreter(): Promise<string> {
  const developer = (await execute('/usr/bin/xcode-select', ['--print-path'], options)).stdout.trim()
  if (developer !== '/Library/Developer/CommandLineTools' && developer !== '/Applications/Xcode.app/Contents/Developer') {
    throw new Error('未找到受支持的 Apple 开发工具')
  }
  const executable = await realpath(join(developer, 'usr/bin/python3'))
  if (!executable.startsWith(developer + '/')) throw new Error('开发工具路径不可信')
  const info = await stat(executable)
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022)) throw new Error('开发工具来源不可信')
  await execute('/usr/bin/codesign', ['--verify', '-R=anchor apple', executable], options)
  return executable
}

// Embedded in the TS plugin so the exact helper ships with the packaged JS.
// Invoke one process per batch, with no shell, user site, imported project
// code, or inherited credentials. Paths and file names are stdin data only.
const cloneBatch = String.raw`
import ctypes, json, os, stat, sys

lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
clone = lib.fclonefileat
clone.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
clone.restype = ctypes.c_int
attrs = lib.flistxattr
attrs.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int]
attrs.restype = ctypes.c_ssize_t
directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
regular = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW

def checked(ok):
    if not ok:
        raise ValueError('invalid clone input')

def walk(parent, parts, created=None):
    fd = os.dup(parent)
    try:
        for i, part in enumerate(parts):
            checked(part not in (b'', b'.', b'..'))
            if created is not None:
                key = tuple(parts[:i+1])
                if key not in created:
                    os.mkdir(part, 0o700, dir_fd=fd)
                    created.add(key)
            child = os.open(part, directory, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise

src, dst, files = json.load(sys.stdin.buffer)
checked(src.startswith('/') and dst.startswith('/') and src != dst and 0 < len(files) <= 2048)
root = os.open('/', directory)
source = walk(root, src.encode('utf-8').split(b'/')[1:])
target = walk(root, dst.encode('utf-8').split(b'/')[1:])
owner = os.fstat(target)
checked(owner.st_uid == os.geteuid() and not owner.st_mode & 0o022)
created = set()
for item in files:
    parts = item['name'].encode('utf-8').split(b'/')
    checked(all(p.lower() not in (b'', b'.', b'..', b'.git', b'.gitattributes') and b'\\' not in p and min(p) >= 32 for p in parts))
    name = parts[-1]
    a = walk(source, parts[:-1])
    b = walk(target, parts[:-1], created)
    original = os.open(name, regular, dir_fd=a)
    info = os.fstat(original)
    checked(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size == item['size'])
    checked(info.st_dev == owner.st_dev and attrs(original, None, 0, 0) == 0)
    # CLONE_NOFOLLOW | CLONE_NOOWNERCOPY. EEXIST and unsupported volumes
    # fail here. There is deliberately no byte-copy fallback in this helper.
    if clone(original, b, name, 0x0001 | 0x0002) != 0:
        raise OSError(ctypes.get_errno(), 'fclonefileat')
    result = os.open(name, regular, dir_fd=b)
    out = os.fstat(result)
    checked(stat.S_ISREG(out.st_mode) and out.st_ino != info.st_ino and out.st_size == info.st_size)
    os.fchmod(result, 0o700 if item['executable'] else 0o600)
    for fd in (a, b, original, result):
        os.close(fd)
print('fclonefileat-v1', len(files))
`

export async function darwinCloner() {
  if (process.platform !== 'darwin') throw new Error('仅适用于 macOS')
  const python = await interpreter()
  return (source: string, target: string, files: Array<{ name: string; size: number; executable: boolean }>) =>
    new Promise<void>((resolve, reject) => {
      const child = execFile(python, ['-I', '-S', '-B', '-c', cloneBatch], { ...options, timeout: 60_000 }, (error, stdout) => {
        if (error || stdout.trim() !== 'fclonefileat-v1 ' + files.length) reject(new Error('macOS 工作树强制克隆失败'))
        else resolve()
      })
      // An early helper exit may close the input stream before all data is
      // written. Rely on the exit code and exact receipt in the callback.
      child.stdin?.on('error', () => {})
      child.stdin?.end(JSON.stringify([source, target, files]))
    })
}
