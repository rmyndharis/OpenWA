from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from openpyxl import Workbook
from ppc_preview import previous_workday, read, summarize

class TestPreview(TestCase):
    header = ['Buyer No','Order No','Design no','Current Status','SEW BALANCE','SHIPMENT']
    good = ['X',1,2,'RUNNING',77,'2026-12-29']
    def test_source_unchanged(self):
        with TemporaryDirectory() as folder:
            p=Path(folder)/'case.xlsx'
            wb=Workbook()
            for row in (self.header,self.good,['X',2,2,'CLOSED',300,'2026-12-29'],['Y',4,3,'RUNNING',55,'2026-12-30']):
                wb.active.append(row)
            wb.save(p)
            original=p.read_bytes()
            data=read(p,'Sheet',date(2026,12,30),'sewing','SHIPMENT')
            self.assertTrue(data['eligible'])
            self.assertIn('Total: 77 pcs',data['text'])
            self.assertEqual(p.read_bytes(),original)
    def test_duplicate_and_blank(self):
        data=summarize(iter([self.header,self.good,self.good,['X',2,2,'RUNNING',None,'2026-12-29']]),date(2026,12,30),'sewing','SHIPMENT')
        self.assertFalse(data['eligible'])
        self.assertEqual(data['reviewRows'],[2,3,4])
    def test_monday(self):
        self.assertEqual(previous_workday(date(2026,12,28)),date(2026,12,26))
