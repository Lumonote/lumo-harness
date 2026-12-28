package sandbox

// Run with isolated Python and /work as cwd. Never resolve a user-provided
// multi-component path in one syscall, even after ZIP preflight. Concurrent
// background tasks may replace a directory with a symlink between operations.
const workspaceScript = `import contextlib, errno, io, json, os, stat, struct, sys, zipfile, zlib

archive_limit = 4 << 20
expanded_limit = 16 << 20
text_limit = 32 << 10
max_entries = 1024
directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
root = os.open(".", directory_flags)

class Invalid(Exception):
    pass

def check(ok):
    if not ok:
        raise Invalid()

def parts(name):
    path = name.split("/")
    check(name.isprintable() and len(name.encode()) <= 384 and len(path) <= 24)
    check(not any(c in name for c in '\\:*?"<>|'))
    for part in path:
        check(part and len(part.encode()) <= 255 and not part.startswith(" ") and not part.endswith((" ", ".")))
    return path

@contextlib.contextmanager
def folder(path, create=False):
    fd = os.dup(root)
    try:
        for part in path:
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, directory_flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)

def regular(info):
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1

def existing(fd, name, directory=False):
    try:
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return
    check(stat.S_ISDIR(info.st_mode) if directory else regular(info))
    return info

def read(path, limit, with_exec=False):
    with folder(path[:-1]) as fd:
        existing(fd, path[-1])
        file = os.open(path[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=fd)
        try:
            info = os.fstat(file)
            check(regular(info) and info.st_size <= limit)
            with os.fdopen(file, "rb", closefd=False) as f:
                data = f.read(limit + 1)
            check(len(data) <= limit)
            return (data, bool(info.st_mode & 0o100)) if with_exec else data
        finally:
            os.close(file)

def write(path, data, executable=None):
    with folder(path[:-1], True) as fd:
        previous = existing(fd, path[-1])
        if executable is None:
            executable = previous and previous.st_mode & 0o100
        tmp = ".upload-" + os.urandom(16).hex()
        file = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        try:
            with os.fdopen(file, "wb") as f:
                f.write(data)
                if executable:
                    os.fchmod(f.fileno(), 0o700)
            os.replace(tmp, path[-1], src_dir_fd=fd, dst_dir_fd=fd)
        except BaseException:
            os.unlink(tmp, dir_fd=fd)
            raise

def entries():
    items = {}
    def visit(fd, prefix):
        with os.scandir(fd) as scan:
            for entry in scan:
                name = prefix + entry.name
                parts(name)
                check(len(items) < max_entries)
                info = os.stat(entry.name, dir_fd=fd, follow_symlinks=False)
                directory = stat.S_ISDIR(info.st_mode)
                check(directory or regular(info))
                items[name] = directory
                if directory:
                    child = os.open(entry.name, directory_flags, dir_fd=fd)
                    try:
                        visit(child, name + "/")
                    finally:
                        os.close(child)
    visit(root, "")
    return items

def export_zip():
    buffer = io.BytesIO()
    left = expanded_limit
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, directory in entries().items():
            if directory:
                archive.writestr(name + "/", b"")
                continue
            data, executable = read(parts(name), left, with_exec=True)
            left -= len(data)
            entry = zipfile.ZipInfo(name)
            entry.external_attr = (stat.S_IFREG | (0o700 if executable else 0o600)) << 16
            archive.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED)
            check(buffer.tell() <= archive_limit)
    check(buffer.tell() <= archive_limit)
    return buffer.getvalue()

def import_zip(data):
    check(len(data) <= archive_limit)
    records, targets = {}, {}
    left = expanded_limit
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        check(len(archive.infolist()) <= max_entries)
        for entry in archive.infolist():
            check(entry.filename == entry.orig_filename and not entry.flag_bits & 1)
            check(entry.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED))
            directory = entry.is_dir()
            mode = stat.S_IFMT(entry.external_attr >> 16)
            check(mode == 0 or mode == (stat.S_IFDIR if directory else stat.S_IFREG))
            path = tuple(parts(entry.filename[:-1] if directory else entry.filename))
            check(path not in records)
            # Count implicit parents and reject file/dir conflicts in either order.
            for i in range(1, len(path) + 1):
                kind = directory or i < len(path)
                check(targets.setdefault(path[:i], kind) == kind and len(targets) <= max_entries)
            check(entry.file_size <= left and (not directory or entry.file_size == 0))
            with archive.open(entry) as source:
                payload = source.read(entry.file_size + 1)
            check(len(payload) == entry.file_size)
            left -= len(payload)
            records[path] = (payload, entry.create_system == 3 and bool((entry.external_attr >> 16) & 0o100))
    # Complete all archive and destination checks before changing any files.
    for path, directory in targets.items():
        try:
            with folder(path[:-1]) as fd:
                existing(fd, path[-1], directory)
        except FileNotFoundError:
            pass
    for path, (payload, executable) in records.items():
        if targets[path]:
            with folder(path, True):
                pass
        else:
            write(path, payload, executable)

def main(action):
    if action in ("read_file", "write_file"):
        line = sys.stdin.buffer.readline(386)
        check(line.endswith(b"\n"))
        name = line[:-1].decode("utf-8")
    if action == "tree":
        names = sorted(k for k, directory in entries().items() if not directory)
        return json.dumps(names, ensure_ascii=False).encode()
    if action == "read_file":
        return read(parts(name), text_limit)
    if action == "write_file":
        data = sys.stdin.buffer.read(text_limit + 1)
        check(len(data) <= text_limit and b"\0" not in data)
        data.decode("utf-8")
        write(parts(name), data)
    elif action == "import_zip":
        import_zip(sys.stdin.buffer.read(archive_limit + 1))
    elif action == "export_zip":
        return export_zip()
    else:
        raise Invalid()
    return b""

try:
    result = b"ok:" + main(*sys.argv[1:])
except (Invalid, ValueError, EOFError, NotImplementedError, zipfile.BadZipFile, zlib.error, struct.error):
    result = b"invalid"
except OSError as e:
    if e.errno not in (errno.ELOOP, errno.ENOENT, errno.EISDIR, errno.ENOTDIR, errno.EACCES,
                        errno.EPERM, errno.ENXIO, errno.ENODEV, errno.EEXIST, errno.EINVAL):
        raise
    result = b"invalid"
sys.stdout.buffer.write(result)
`
