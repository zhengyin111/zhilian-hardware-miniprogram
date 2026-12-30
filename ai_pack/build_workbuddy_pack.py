#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从 WorkBuddy 弱电配单专家包生成「干净基线」知识与技能移交包。

产出：
  ai_pack/workbuddy_clean_base.json            可审计的离线移交包
  cloudfunctions/aiConfig/workbuddy_pack.js    aiConfig 云函数内置模块（后台一键导入）

来源文件（只读）：
  elv-quote-expert/agents/elv-quote-expert.md
  elv-quote-expert/skills/elv-quote-toolkit/SKILL.md
  elv-quote-expert/skills/elv-quote-toolkit/data/rules.md
"""
import io
import json
import os
import re

PKG = '/Users/zhengyin/.workbuddy/plugins/marketplaces/my-experts/plugins/elv-quote-expert'
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AGENT = os.path.join(PKG, 'agents', 'elv-quote-expert.md')
SKILL = os.path.join(PKG, 'skills', 'elv-quote-toolkit', 'SKILL.md')
RULES = os.path.join(PKG, 'skills', 'elv-quote-toolkit', 'data', 'rules.md')
VERSION = '2026-12-30.1'
TAG = 'workbuddy_clean_base'


def read(p):
    return io.open(p, encoding='utf-8').read().strip()


def split_sections(text, max_chars=6000):
    """按 ## 二级标题拆条；超长块再按 ### 或空行段落聚合成 <=max_chars 的片段。"""
    parts = re.split(r'(?m)^(?=## )', text)
    out = []
    for p in parts:
        p = p.strip()
        if not p:
            continue
        lines = p.splitlines()
        title = re.sub(r'^##\s*', '', lines[0]).strip() or '未命名'
        body = '\n'.join(lines[1:]).strip()
        if len(body) <= max_chars:
            out.append((title, body))
            continue
        # 超长：优先按 ### 三级标题分，否则按空行段落聚合
        sub = re.split(r'(?m)^(?=### )', body)
        if len(sub) <= 1:
            blocks = re.split(r'\n\s*\n', body)
        else:
            blocks = sub
        buf = ''
        idx = 1
        for b in blocks:
            b = b.strip()
            if not b:
                continue
            if buf and len(buf) + len(b) + 2 > max_chars:
                out.append((title + '（%d）' % idx, buf.strip()))
                buf = ''
                idx += 1
            buf = (buf + '\n\n' + b).strip() if buf else b
        if buf:
            out.append((title + (('（%d）' % idx) if idx > 1 else ''), buf.strip()))
    return out


def main():
    a = read(AGENT)
    s = read(SKILL)
    r = read(RULES)

    skills = [
        {
            'name': '弱电配单专家（WorkBuddy 完整版）',
            'desc': '干净基线唯一选型与交付依据，来自 WorkBuddy elv-quote-expert 完整提示词',
            'content': a,
            'tags': [TAG, 'workbuddy_pack'],
        },
        {
            'name': '弱电配单工具包使用手册（WorkBuddy）',
            'desc': 'WorkBuddy elv-quote-toolkit 的工具使用与输入识别路径',
            'content': s,
            'tags': [TAG, 'workbuddy_pack'],
        },
        {
            'name': '配单铁律执行版（WorkBuddy）',
            'desc': 'WorkBuddy 价格纪律/选型铁律/视觉三读/交付与学习纪律执行版',
            'content': r,
            'tags': [TAG, 'workbuddy_pack'],
        },
    ]

    knowledge = []
    seen = set()
    for src_label, src_text in [('专家提示词', a), ('工具包手册', s), ('铁律执行版', r)]:
        for title, body in split_sections(src_text, max_chars=6000):
            t = '【WB基线｜%s】%s' % (src_label, title[:60])
            if t in seen or not body:
                continue
            seen.add(t)
            knowledge.append({
                'title': t,
                'content': body,
                'tags': [TAG, 'workbuddy_pack', src_label],
            })

    pack = {
        'packId': TAG,
        'packVersion': VERSION,
        'source': 'WorkBuddy elv-quote-expert（用户长期学习沉淀）',
        'note': '干净基线：导入后 aiChat 不再注入旧内置规则/训练沉淀/偏好；聊天不自主学习，仅后台手动升级。',
        'skills': skills,
        'knowledge': knowledge,
        # 数据资产仅登记，不进提示词；需后续工具化（云函数 + 云数据库价档）
        'dataAssets': [
            {'name': 'shengwei.csv', 'desc': '胜为静态价库 2590 款（工程商口径）', 'role': '待工具化'},
            {'name': '胜为铜缆报价表_26年12X1.xlsx', 'desc': '铜缆 289 款 × 当日 1#铜价档', 'role': '待工具化'},
            {'name': '胜为渠道事业部光缆报价表（经销商工程商版）.xlsx', 'desc': '光缆 200 款固定牌价', 'role': '待工具化'},
            {'name': '力锐斯蓄电池报价表（经销商工程商版）.xlsx', 'desc': '11 型号 × 36 容量 × 12 铅价档', 'role': '待工具化'},
            {'name': 'shengwei_stopped.csv', 'desc': '胜为停产清单 70 条', 'role': '待工具化'},
            {'name': 'ruijie_stopped.csv', 'desc': '锐捷停产清单 98 条', 'role': '待工具化'},
        ],
    }

    json_path = os.path.join(ROOT, 'ai_pack', 'workbuddy_clean_base.json')
    with io.open(json_path, 'w', encoding='utf-8') as f:
        json.dump(pack, f, ensure_ascii=False, indent=2)

    js_path = os.path.join(ROOT, 'cloudfunctions', 'aiConfig', 'workbuddy_pack.js')
    with io.open(js_path, 'w', encoding='utf-8') as f:
        f.write('// cloudfunctions/aiConfig/workbuddy_pack.js —— WorkBuddy 知识与技能干净基线移交包\n')
        f.write('// 由 ai_pack/build_workbuddy_pack.py 从 elv-quote-expert 生成；请勿手工编辑，改源后重跑生成脚本。\n')
        f.write('module.exports = ')
        json.dump(pack, f, ensure_ascii=False, separators=(',', ':'))
        f.write(';\n')

    print('pack ok: skills=%d knowledge=%d agentChars=%d jsBytes=%d' % (
        len(skills), len(knowledge), len(a), os.path.getsize(js_path)))


if __name__ == '__main__':
    main()
