"""Render original, text-free neural light artwork. Requires numpy and Pillow.
No third-party imagery, model output or brand marks are used.
"""
from pathlib import Path
import math
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

SIZE = 1536
rng = np.random.default_rng(4812)
y, x = np.mgrid[-1:1:complex(SIZE), -1:1:complex(SIZE)]
r = np.sqrt(x*x + y*y)
base = np.zeros((SIZE, SIZE, 3), dtype=np.float32) + [5, 10, 22]
# Atmospheric depth and a broad reflected pool of light.
for cx, cy, scale, shade in [(-.22,-.2,.55,[4,32,44]),(.35,.24,.45,[26,9,46]),(0,.62,.4,[1,16,25])]:
    fog = np.exp(-((x-cx)**2+(y-cy)**2)/(scale*scale))
    base += fog[...,None] * shade
R = .63
inside = r < R
z = np.sqrt(np.maximum(0, R*R-r*r))/R
rim = np.exp(-((r-R)/.009)**2)
# A translucent surface: cool light above, violet reflected along the lower edge.
shade = np.stack([12+40*(x+1)/2, 37+56*(1-x)/2, 75+65*(1+y)/2], axis=-1)
base += shade * (inside*(.08+.16*z))[...,None]
base += rim[...,None]*np.stack([25+50*(x+1)/2,85+90*(1-x)/2,125+90*(1+y)/2],axis=-1)*.6
cloud = np.exp(-((x+.23)**2+(y+.2)**2)/.09) * inside
base += cloud[...,None]*[15,52,62]
base += rng.normal(0,.35,(SIZE,SIZE,1))
background = Image.fromarray(np.uint8(np.clip(base,0,255)))
lines = Image.new('RGB',(SIZE,SIZE))
draw = ImageDraw.Draw(lines)
def project(v):
    # Mild perspective gives front nodes more breathing room.
    factor = 1 + v[2]*.14
    return ((v[0]*factor+1)*SIZE/2,(v[1]*factor+1)*SIZE/2)
def rotate(points, ax, ay, az):
    for angle, pair in [(ax,(1,2)),(ay,(0,2)),(az,(0,1))]:
        a,b=pair;va=points[:,a].copy();vb=points[:,b].copy()
        points[:,a]=va*np.cos(angle)-vb*np.sin(angle)
        points[:,b]=va*np.sin(angle)+vb*np.cos(angle)
    return points
# Fine light filaments curl around a three-dimensional core, never forming a symbol.
for band in range(23):
    t=np.linspace(0,2*np.pi,800)
    phase=band/23*2*np.pi
    radius=.49+.07*np.sin(t*3+phase)
    pts=np.column_stack([radius*np.cos(t),radius*np.sin(t),.18*np.sin(t*2+phase)])
    pts=rotate(pts, .38+band*.095, .15+band*.11, -.6)
    for i in range(len(pts)-1):
        depth=(pts[i,2]+.63)/1.26
        brightness=.16+.62*depth**2
        mix=(np.sin(t[i]+phase)+1)/2
        color=tuple(int(c*brightness) for c in [55+110*mix,195-45*mix,235])
        draw.line([project(pts[i]),project(pts[i+1])],fill=color,width=1 if depth<.5 else 2)
# Distributed connected nodes: a sparse neural mesh, with no central logo.
n=210;i=np.arange(n);phi=np.pi*(3-np.sqrt(5));vy=1-(i+.5)/n*2
vr=np.sqrt(1-vy*vy)
points=np.column_stack([np.cos(i*phi)*vr,vy,np.sin(i*phi)*vr])*R
points=rotate(points,.1,.3,.18)
for a in np.argsort(points[:,2]):
    near=np.argsort(np.sum((points-points[a])**2,axis=1))[1:4]
    for b in near:
        if b<a:continue
        depth=(points[a,2]+points[b,2]+2*R)/(4*R)
        strength=.06+.32*depth**3
        draw.line([project(points[a]),project(points[b])],fill=tuple(int(c*strength) for c in [65,205,245]),width=1)
    u,v=project(points[a]);depth=(points[a,2]+R)/(2*R)
    radius=1.1+2.1*depth**4
    color=tuple(int(c*(.17+.83*depth**3)) for c in [175,240,255])
    draw.ellipse((u-radius,v-radius,u+radius,v+radius),fill=color)
# A few luminous synapses bring focus without letters or a trademark shape.
for idx in [12,35,67,91,124,165]:
    p=points[idx]
    if p[2]<-.1:continue
    u,v=project(p);rr=3.6
    draw.ellipse((u-rr,v-rr,u+rr,v+rr),fill=(225,252,255))
light=np.array(lines,dtype=np.float32)
wide=np.array(lines.filter(ImageFilter.GaussianBlur(15)),dtype=np.float32)
soft=np.array(lines.filter(ImageFilter.GaussianBlur(4)),dtype=np.float32)
result=np.array(background,dtype=np.float32)+light*.92+soft*.85+wide*1.7
out=Image.fromarray(np.uint8(np.clip(result,0,255))).resize((1024,1024),Image.Resampling.LANCZOS)
path=Path(__file__).parent/'icons'/'lumo-neural.png'
out.save(path)
print(path)
