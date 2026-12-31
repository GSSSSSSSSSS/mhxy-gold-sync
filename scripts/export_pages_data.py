# -*- coding: utf-8 -*-
"""从 WorkBuddy 云数据库导出本地网页端所需数据，生成 web/data.js"""
import json
import os
import urllib.parse
import urllib.request
from collections import defaultdict

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(BASE, 'web', 'data.js')
os.makedirs(os.path.dirname(OUT), exist_ok=True)

API = 'https://mp-api.app.workbuddy.host/.cloud/database/rest/'
KEY = os.environ.get('WB_ACCESS_KEY', 'wbpk_bj8mzfDX7AVnlTT3JOqrah_YHM03MGAQ0hdPffZMFbuN4kyj61zzEoa')
HEADERS = {'x-wb-webapp-access-key': KEY}


def get(path):
    req = urllib.request.Request(API + path, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)


def main():
    latest = get('gold_quotes?select=collected_at&order=collected_at.desc&limit=1')
    if not latest:
        raise RuntimeError('云数据库暂无快照')
    collected_at = latest[0]['collected_at']

    quotes = get(
        'gold_quotes?select=snapshot_id,collected_at,source_group,source_id,region,server_name,'
        'weekly_tag,price,change_1d,change_7d&collected_at=' +
        urllib.parse.quote('eq.' + collected_at) +
        '&order=price.desc&limit=500'
    )
    index = get('market_index?select=day,avg_price,quote_count&order=day.asc&limit=60')

    # 分页拉取全部 server_history（按天升序，每页 1000 行）
    history_rows = []
    offset = 0
    page_size = 1000
    while True:
        batch = get(
            'server_history?select=source_group,source_id,day,price&order=day.asc'
            '&limit=%d&offset=%d' % (page_size, offset)
        )
        history_rows.extend(batch)
        if len(batch) < page_size:
            break
        offset += page_size
        if offset > 30000:
            break

    series_map = defaultdict(list)
    for r in history_rows:
        key = '%s:%s' % (r['source_group'], r['source_id'])
        series_map[key].append((str(r['day'])[:10], float(r['price'])))

    series = {}
    for key, pairs in series_map.items():
        pairs.sort(key=lambda x: x[0])
        series[key] = {
            'days': [p[0] for p in pairs],
            'prices': [p[1] for p in pairs],
        }

    payload = {
        'collectedAt': collected_at,
        'quotes': quotes,
        'index': index,
        'series': series,
    }
    with open(OUT, 'w', encoding='utf-8') as f:
        f.write('window.MHXY_WEB_DATA = ')
        json.dump(payload, f, ensure_ascii=False, separators=(',', ':'))
        f.write(';\n')
    print('exported', OUT, os.path.getsize(OUT), 'bytes',
          '| quotes=%d index=%d history_rows=%d series=%d' %
          (len(quotes), len(index), len(history_rows), len(series)))


if __name__ == '__main__':
    main()
