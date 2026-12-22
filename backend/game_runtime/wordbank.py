"""Curated Chinese word pairs for Undercover (谁是卧底)."""

from __future__ import annotations

import random
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

WORD_CATEGORIES: Dict[str, List[Tuple[str, str]]] = {
    "美食饮品": [
        ("牛奶", "豆浆"),
        ("火锅", "麻辣烫"),
        ("咖啡", "奶茶"),
        ("馒头", "包子"),
        ("烤串", "炸鸡"),
        ("西瓜", "哈密瓜"),
        ("饺子", "馄饨"),
        ("泡面", "螺蛳粉"),
        ("可乐", "雪碧"),
        ("冰淇淋", "刨冰"),
        ("酸奶", "养乐多"),
        ("汉堡", "三明治"),
        ("煎饼", "手抓饼"),
        ("橘子", "橙子"),
        ("米线", "拉面"),
    ],
    "生活日常": [
        ("空调", "电风扇"),
        ("口罩", "面具"),
        ("地铁", "高铁"),
        ("口红", "唇膏"),
        ("牙刷", "电动牙刷"),
        ("雨伞", "雨衣"),
        ("沙发", "床"),
        ("眼镜", "隐形眼镜"),
        ("闹钟", "公鸡"),
        ("外卖", "快递"),
        ("电梯", "扶梯"),
        ("枕头", "抱枕"),
        ("洗澡", "泡温泉"),
        ("耳机", "音箱"),
        ("钱包", "卡包"),
    ],
    "职场科技": [
        ("微信", "QQ"),
        ("程序员", "黑客"),
        ("老板", "甲方"),
        ("加班", "熬夜"),
        ("简历", "情书"),
        ("PPT", "Word"),
        ("周报", "日记"),
        ("手机", "平板"),
        ("键盘", "钢琴"),
        ("充电宝", "电池"),
        ("人工智能", "机器人"),
        ("朋友圈", "微博"),
        ("短视频", "直播"),
        ("会议室", "教室"),
        ("年终奖", "压岁钱"),
    ],
    "文娱角色": [
        ("蜘蛛侠", "蝙蝠侠"),
        ("孙悟空", "猪八戒"),
        ("侦探", "警察"),
        ("魔术师", "骗子"),
        ("演员", "配音员"),
        ("漫画", "小说"),
        ("演唱会", "KTV"),
        ("剧本杀", "狼人杀"),
        ("密室逃脱", "鬼屋"),
        ("武侠", "仙侠"),
        ("相声", "脱口秀"),
        ("皇帝", "总裁"),
        ("英雄", "反派"),
        ("魔法", "超能力"),
        ("童话", "神话"),
    ],
    "自然动物": [
        ("猫咪", "老虎"),
        ("柴犬", "狐狸"),
        ("企鹅", "鸭子"),
        ("蝴蝶", "蜜蜂"),
        ("太阳", "月亮"),
        ("下雪", "冰雹"),
        ("大海", "湖泊"),
        ("沙漠", "海滩"),
        ("玫瑰", "月季"),
        ("熊猫", "北极熊"),
    ],
}


def list_categories() -> List[Dict[str, object]]:
    total = sum(len(v) for v in WORD_CATEGORIES.values())
    items: List[Dict[str, object]] = [
        {"id": "random", "label": "全题库随机", "count": total},
    ]
    for cat, pairs in WORD_CATEGORIES.items():
        items.append({"id": cat, "label": cat, "count": len(pairs)})
    return items


def pick_word_pair(
    *,
    category: Optional[str] = None,
    used_pairs: Optional[Iterable[Sequence[str]]] = None,
    rng: Optional[random.Random] = None,
) -> Tuple[str, str, str]:
    """Return `(civilian_word, undercover_word, resolved_category)` with random orientation."""
    r = rng or random
    cat_clean = str(category or "").strip()
    pool: List[Tuple[str, str, str]] = []
    if cat_clean and cat_clean != "random" and cat_clean in WORD_CATEGORIES:
        for a, b in WORD_CATEGORIES[cat_clean]:
            pool.append((a, b, cat_clean))
    else:
        for cname, pairs in WORD_CATEGORIES.items():
            for a, b in pairs:
                pool.append((a, b, cname))

    used_keys = {
        tuple(sorted((str(p[0]).strip(), str(p[1]).strip())))
        for p in (used_pairs or [])
        if len(p) >= 2
    }
    fresh = [
        item for item in pool
        if tuple(sorted((item[0], item[1]))) not in used_keys
    ]
    chosen_pool = fresh if fresh else pool
    a, b, resolved_cat = r.choice(chosen_pool)
    if r.random() < 0.5:
        return a, b, resolved_cat
    return b, a, resolved_cat
