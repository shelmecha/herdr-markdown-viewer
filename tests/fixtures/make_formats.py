"""Writes the small synthetic files that tests/formats.test.mjs reads.

Needs: pillow, openpyxl, python-docx, python-pptx, reportlab. Run from the repository root:
    python tests/fixtures/make_formats.py
"""
import datetime, gzip, io, os, tarfile, zipfile

F = os.path.join(os.path.dirname(os.path.abspath(__file__)), "formats")
os.makedirs(F, exist_ok=True)

from PIL import Image, ImageDraw
im = Image.new("RGB", (48, 30), (36, 41, 54))
ImageDraw.Draw(im).rectangle([6, 6, 41, 23], fill=(229, 148, 191))
for name in ["png", "jpg", "webp", "bmp", "gif", "tiff"]:
    im.save(f"{F}/photo.{name}")
im.save(f"{F}/photo-lossless.webp", lossless=True)
im.resize((32, 32)).save(f"{F}/icon.ico")
try:
    im.save(f"{F}/photo.avif")
except Exception as error:
    print("no avif:", error)
with open(f"{F}/logo.svg", "w", encoding="utf-8", newline="\n") as f:
    f.write('<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="120" viewBox="0 0 240 160">'
            '<rect width="240" height="160" rx="16" fill="#242936"/><circle cx="120" cy="80" r="48" fill="#e594bf"/></svg>\n')

import openpyxl
wb = openpyxl.Workbook(); ws = wb.active; ws.title = "People"
ws.append(["id", "name", "joined", "score", "active", "note"])
for i in range(1, 41):
    ws.append([i, f"Person {i}", datetime.date(2024, 1, 1) + datetime.timedelta(days=i), round(i * 1.25, 2), i % 2 == 0, "multi\nline" if i == 3 else None])
ws["H2"] = "=SUM(D2:D41)"
ws2 = wb.create_sheet("Totals & <Notes>")
ws2.append(["metric", "value"]); ws2.append(["count", 40]); ws2.append(["ratio", 0.1 + 0.2])
ws2.append(["when", datetime.datetime(2026, 12, 11, 9, 30)]); ws2.append(["clock", datetime.time(14, 5)])
ws2["A9"] = "after a gap"; ws2["C9"] = "caf\u00e9 \u2713"
wb.create_sheet("Empty")
wb.save(f"{F}/book.xlsx")

import docx
doc = docx.Document(); doc.add_heading("Quarterly report", 0); doc.add_heading("Summary", 1)
p = doc.add_paragraph("Plain text with "); r = p.add_run("bold"); r.bold = True; p.add_run(" and "); r = p.add_run("italic"); r.italic = True
p.add_run(" words & <angle> marks, snake_case and 2 * 3.")
doc.add_paragraph("First bullet", style="List Bullet"); doc.add_paragraph("Second bullet", style="List Bullet")
doc.add_paragraph("Step one", style="List Number"); doc.add_paragraph("Step two", style="List Number")
doc.add_heading("Numbers", 2)
t = doc.add_table(rows=3, cols=3)
for r_i, row in enumerate([["Item", "Qty", "Price"], ["Widget", "4", "9.50"], ["Gadget | pipe", "2", "20.00"]]):
    for c_i, v in enumerate(row): t.cell(r_i, c_i).text = v
doc.add_paragraph("# not a heading")
doc.add_paragraph("Closing line with caf\u00e9 \u2713 \U0001F600.")
doc.save(f"{F}/report.docx")

from pptx import Presentation
from pptx.util import Inches
prs = Presentation()
prs.core_properties.last_modified_by = ""  # the default template names its author
s = prs.slides.add_slide(prs.slide_layouts[0]); s.shapes.title.text = "Deck title"; s.placeholders[1].text = "Subtitle line"
s = prs.slides.add_slide(prs.slide_layouts[1]); s.shapes.title.text = "Agenda"; tf = s.placeholders[1].text_frame
tf.text = "Point one"; q = tf.add_paragraph(); q.text = "Point two"; q = tf.add_paragraph(); q.text = "Nested point"; q.level = 1
s.notes_slide.notes_text_frame.text = "Speaker note here"
s = prs.slides.add_slide(prs.slide_layouts[5]); s.shapes.title.text = "Numbers"
tb = s.shapes.add_table(2, 2, Inches(1), Inches(2), Inches(4), Inches(1)).table
tb.cell(0, 0).text = "Item"; tb.cell(0, 1).text = "Qty"; tb.cell(1, 0).text = "Widget"; tb.cell(1, 1).text = "4"
s = prs.slides.add_slide(prs.slide_layouts[6])
prs.save(f"{F}/deck.pptx")

from reportlab.pdfgen import canvas
c = canvas.Canvas(f"{F}/paper.pdf", pagesize=(612, 792), invariant=1)
for page in range(1, 4):
    c.setFont("Helvetica-Bold", 28); c.drawString(72, 700, f"Page {page} of 3"); c.setFont("Helvetica", 12)
    for line in range(12): c.drawString(72, 660 - line * 18, f"Line {line + 1}: the quick brown fox jumps over the lazy dog.")
    c.showPage()
c.save()

when = (2026, 12, 11, 9, 30, 0)
with zipfile.ZipFile(f"{F}/bundle.zip", "w") as z:
    for name, body, how in [("readme.txt", "hello zip\n", zipfile.ZIP_STORED), ("data/rows.csv", "a,b\n1,2\n" * 50, zipfile.ZIP_DEFLATED), ("data/caf\u00e9.txt", "accent\n", zipfile.ZIP_DEFLATED)]:
        info = zipfile.ZipInfo(name, when); info.compress_type = how; z.writestr(info, body)
    z.writestr(zipfile.ZipInfo("empty/", when), "")
raw = io.BytesIO()
with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as tar:
    for name, body in [("pkg/readme.txt", b"hello tar\n"), ("pkg/" + "deep/" * 30 + "long-name-file.txt", b"x" * 700)]:
        info = tarfile.TarInfo(name); info.size = len(body); info.mtime = 1796981400; tar.addfile(info, io.BytesIO(body))
    info = tarfile.TarInfo("pkg/sub"); info.type = tarfile.DIRTYPE; info.mtime = 1796981400; tar.addfile(info)
open(f"{F}/bundle.tar", "wb").write(raw.getvalue())
for name, body in [("bundle.tar.gz", raw.getvalue()), ("people.csv.gz", "id,name\n1,Ana\n2,Ben\n3,caf\u00e9 \u2713\n".encode()),
                   ("events.jsonl.gz", b"".join(b'{"type":"event","n":%d}\n' % i for i in range(20)))]:
    with open(f"{F}/{name}", "wb") as out, gzip.GzipFile(fileobj=out, mode="wb", mtime=0, filename="") as g: g.write(body)
print(sorted(os.listdir(F)))
