"""Rasterize Lucide vector sources with the optional flat appearance palette."""
from pathlib import Path
from urllib.request import urlopen
import fitz
ROOT=Path(__file__).resolve().parents[1]
CACHE=ROOT/'data'/'design-fonts'
ICONS=ROOT/'miniprogram'/'assets'/'icons'
for name,source in [('classroom','panels-top-left'),('courses','book-open'),('tasks','list-checks'),('profile','user-round')]:
    cached=CACHE/(name+'.svg')
    if cached.exists(): svg=cached.read_text(encoding='utf-8')
    else:
        with urlopen(f'https://raw.githubusercontent.com/lucide-icons/lucide/main/icons/{source}.svg',timeout=30) as r:
            svg=r.read().decode('utf-8')
    for theme,colors in [('light',{'normal':'#636366','active':'#0066cc'}),('dark',{'normal':'#aeaeb2','active':'#409cff'})]:
        for state,color in colors.items():
            with fitz.open(stream=svg.replace('currentColor',color).encode(),filetype='svg') as doc:
                doc[0].get_pixmap(matrix=fitz.Matrix(3,3),alpha=True).save(ICONS/f'flat-{name}-{theme}-{state}.png')
print('Generated 16 flat-style icons from existing Lucide vector sources; existing icons preserved.')
