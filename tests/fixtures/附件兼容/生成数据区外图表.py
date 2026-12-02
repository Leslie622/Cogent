"""本项目合成的 XLSX 图表裁切回归夹具；用随包 cogent-python 手动重建。"""
from pathlib import Path

from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference

workbook = Workbook()
sheet = workbook.active
for row in [('Category', 'Value'), ('A', 10), ('B', 20), ('C', 30)]:
    sheet.append(row)
chart = BarChart()
chart.add_data(Reference(sheet, min_col=2, min_row=1, max_row=4), titles_from_data=True)
chart.set_categories(Reference(sheet, min_col=1, min_row=2, max_row=4))
chart.series[0].graphicalProperties.solidFill = 'FF0000'
chart.width, chart.height = 15, 7.5
sheet.add_chart(chart, 'D10')
sheet.page_setup.orientation = 'landscape'
sheet.page_setup.fitToWidth = sheet.page_setup.fitToHeight = 1
sheet.sheet_properties.pageSetUpPr.fitToPage = True
workbook.save(Path(__file__).with_name('数据区外图表.xlsx'))
