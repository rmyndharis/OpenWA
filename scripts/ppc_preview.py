"""Read-only PPC preview for the OpenWA office outbox. Does not use the network."""
import argparse
import datetime as dt
import json
import re
from collections import Counter, defaultdict
from pathlib import Path
from openpyxl import load_workbook

IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
FIELDS = {
    'buyer': ('BUYER NO', 'BUYER'), 'order': ('ORDER NO', 'ORDER'),
    'design': ('DESIGN NO', 'DESIGN'), 'status': ('CURRENT STATUS', 'STATUS'),
    'cutting': ('CUT BALANCE', 'CUTTING BALANCE', 'CUT BAL'),
    'sewing': ('SEW BALANCE', 'SEWING BALANCE', 'SEW BAL'),
    'checking': ('CHECKING BALANCE', 'CHECK BALANCE'),
    'packing': ('PACK BALANCE', 'PACKING BALANCE', 'PACK BAL')
}


def previous_workday(today):
    day = today - dt.timedelta(days=1)
    return day - dt.timedelta(days=1) if day.weekday() == 6 else day


def norm(value):
    return ' '.join(str(value or '').upper().replace('.', '').split())


def as_date(value):
    if isinstance(value, dt.datetime):
        return value.date()
    if isinstance(value, dt.date):
        return value
    for fmt in ('%Y-%m-%d', '%d-%m-%Y', '%d/%m/%Y'):
        try:
            return dt.datetime.strptime(str(value), fmt).date()
        except ValueError:
            continue
    raise ValueError('Unrecognized date')


def summarize(rows, report_day, department, target_column):
    headers = [norm(c) for c in next(rows, [])]
    def column(options):
        for name in options:
            if headers.count(name) > 1:
                raise ValueError('Duplicate column ' + name)
            if name in headers:
                return headers.index(name)
        raise ValueError('Missing column ' + options[0])
    indexes = {key: column(FIELDS[key]) for key in ('buyer','order','design','status',department)}
    target = column([norm(target_column)])
    candidates = defaultdict(list)
    held, skipped = [], 0
    for number, row in enumerate(rows, 2):
        if norm(row[indexes['status']]) != 'RUNNING':
            skipped += 1
            continue
        identity = tuple(norm(row[indexes[k]]) for k in ('buyer','order','design'))
        if identity[0] in ('TOTAL', 'GRAND TOTAL', 'SUBTOTAL'):
            skipped += 1
            continue
        if not all(identity) or not re.fullmatch(r'[A-Z0-9 ./_-]{1,50}',identity[0]):
            held.append(number)
            continue
        candidates[identity].append((number,row))
    totals = Counter()
    for identity, group in candidates.items():
        if len(group) != 1:
            held.extend(n for n,_ in group)
            continue
        number,row = group[0]
        qty = row[indexes[department]]
        try:
            age = (report_day - as_date(row[target])).days
            if isinstance(qty,bool) or qty is None or int(qty) != float(qty) or int(qty)<0:
                raise ValueError
        except (TypeError,ValueError,OverflowError):
            held.append(number)
            continue
        if age >= 1 and qty > 0:
            totals[identity[0]] += int(qty)
        else:
            skipped += 1
    text = [f'PPC | {department.title()} pending | {report_day.isoformat()}',
            f'Overdue by at least 1 day against {target_column}']
    text += [f'{buyer}: {qty:,} pcs' for buyer,qty in sorted(totals.items())]
    text.append(f'Total: {sum(totals.values()):,} pcs')
    message = '\n'.join(text)
    if len(message)>3000:
        raise ValueError('Split report by buyer before importing')
    return {'workspace':'office','reference':f'ppc-{department}-{report_day}',
            'text':message, 'skipped':skipped, 'reviewRows':sorted(held),
            'eligible':bool(totals) and not held}


def read(path, sheet, day, department, target):
    path = Path(path)
    if path.name.startswith('~$') or path.with_name('~$'+path.name).exists():
        raise ValueError('Close Excel before taking a snapshot')
    stamp = path.stat().st_mtime_ns
    wb = load_workbook(path, read_only=True, data_only=True, keep_links=False)
    try:
        data = summarize(wb[sheet].values, day, department, target)
    finally:
        wb.close()
    if path.stat().st_mtime_ns != stamp:
        raise ValueError('Workbook changed during preview')
    return data


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('workbook',type=Path)
    parser.add_argument('--sheet',default='po,ct,sew,pk')
    parser.add_argument('--department',choices=['cutting','sewing','checking','packing'],default='sewing')
    parser.add_argument('--target',required=True,help='Verified due-date header, for example SHIPMENT')
    parser.add_argument('--date',type=dt.date.fromisoformat,default=previous_workday(dt.datetime.now(IST).date()))
    args = parser.parse_args()
    preview = read(args.workbook,args.sheet,args.date,args.department,args.target)
    print(preview['text'])
    if not preview['eligible']:
        raise SystemExit('No upload created. Empty report or rows requiring review: '+str(preview['reviewRows']))
    destination = args.workbook.with_name(preview['reference']+'.json')
    with destination.open('x',encoding='utf8') as output:
        json.dump(preview,output,ensure_ascii=False,indent=2)
    print('Local preview saved to',destination)
