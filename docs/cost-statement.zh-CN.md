# 按验收需求生成持续开发服务账单

合作开始时约定公开价、汇率、适用范围、折扣、封顶和月预算。以后把适用条款填入已验收的需求，同一需求的多次发布共用一个编号。合同已覆盖或质保范围内的工作可标为 `included`。仅有分摊记录时保留 `pending`。开发计价金额按约定的公开价折算，与供应商实扣、客户已付款是不同的记录。

## 跑一次共享改造

把下面的虚构样例保存到仓库外的私有 `private.json`。`items` 里的 `id`、`title` 和 `day` 会原样给本户看。请为每户单独编写可公开的编号和标题，避免写入会话号、内部工单、其他客户或分摊比例。工具只按字段隔离，无法判断标题含义。

```json
{
  "items": [
    {"appId":"a","id":"A1","day":"2026-12-06","title":"报表导出提速"},
    {"appId":"a","id":"A2","day":"2026-12-07","title":"新增库存列"},
    {"appId":"b","id":"B1","day":"2026-12-06","title":"加快订单下载"},
    {"appId":"b","id":"B2","day":"2026-12-07","title":"按门店汇总"}
  ],
  "sources": [
    {
      "id":"shared","amountCents":510742,
      "claimedSessions":[{"sessionId":"s1","sinceIso":"2026-12-05T01:00:00Z","untilIso":"2026-12-05T03:00:00Z"}],
      "shares":[{"appId":"a","id":"A1","bps":8000},{"appId":"b","id":"B1","bps":2000}]
    },
    {
      "id":"inventory","amountCents":81675,
      "claimedSessions":[{"sessionId":"s2","sinceIso":"2026-12-06T04:00:00Z","untilIso":"2026-12-06T05:00:00Z"}],
      "shares":[{"appId":"a","id":"A2","bps":10000}]
    },
    {
      "id":"stores","amountCents":388919,
      "claimedSessions":[{"sessionId":"s3","sinceIso":"2026-12-06T06:00:00Z","untilIso":"2026-12-06T08:00:00Z"}],
      "shares":[{"appId":"b","id":"B2","bps":10000}]
    }
  ],
  "budgets":[{"appId":"a","month":"2026-12","limitCents":500000}]
}
```

```bash
shipbox cost statement --input private.json --app a --json
shipbox cost statement --input private.json --app b --json
```

共享部分分别为 408594 分和 102148 分。加上专属部分，甲户共 490269 分，乙户共 491067 分。两户此时都没有确定应付款。甲户输出如下。

```json
{
  "version": 1,
  "appId": "a",
  "items": [
    {"id":"A1","day":"2026-12-06","title":"报表导出提速","amountCents":408594,"status":"pending","payableCents":null},
    {"id":"A2","day":"2026-12-07","title":"新增库存列","amountCents":81675,"status":"pending","payableCents":null}
  ]
}
```

## 从项目报告复算

```bash
shipbox cost project demo --since 2026-12-05 --until 2026-12-05 --json > report.json
```

确认报告只含这笔工作。把 `sources` 中对应来源的 `amountCents` 和 `claimedSessions` 一起换成 `report` 字段，其值为 `report.json` 的完整 JSON 对象。保留来源的 `id` 和 `shares`。私下归档当时的用量、价目、汇率、分摊依据和各次输入，便于复核。

命令读取 `total.cny`，对照 `releaseNoteCost.costCny`，使用 `releaseNoteCost.costDetail.claimedSessions` 查重。历史基数、会话汇总和模型汇总均不另计。复算使用已保存的金额，不查询当前价格。报告若有警告、未匹配的模型、缺失汇率或轮次无法核对，关联的 `priced` 项转为 `pending`。没有可查重区间或金额对不上时整单报错。手工录入的分值和区间需由经办人对照原始记录核实。

## 分摊、优惠和预算的顺序

1. 每笔来源有唯一 `id`。同一会话的 UTC 区间首尾均包含在内，精确到毫秒。即使来源编号不同，区间重叠也会拒绝。每笔来源对每户只分一次，`bps` 为正整数，合计 10000。先取整分，再按小数余数从大到小补分，并列时 `appId` 升序优先。
2. `shares` 的 `appId` 和 `id` 共同指向唯一验收需求。把同一需求的两次发布各 20000 分都指向 `a` 的 `A1`，并为这条需求设置 `"status":"priced","capCents":15000`，就会列出 40000 分、应付 15000 分。跨月发布也只按验收日 `day` 归入一个月。
3. `priced` 按本户合计金额先折扣再封顶。可选 `discountBps` 表示减免比例，取 0 至 10000 的整数，例如 2500 表示减免 25%。折后应付四舍五入到分。`included` 应付 0，省略状态或写 `pending` 应付为 `null`。只有 `priced` 可以填折扣和封顶。金额均为非负安全整数分。
4. `budgets` 可省略，每户每月最多一条。按验收日、公开编号升序扣减当月可用额度。超出余额的整项转为 `pending`，不占额度，后续能放入余额的项目仍可计价。未设置预算的月份不限制额度。

每次把完整来源和相关月份全部需求一起输入。命令只读，重复运行不会累计收费。不同文件之间没有持久查重或预算记录。请在一份私有总表里维护历史，按户导出并核对 `appId` 后再交付。输入有误时命令返回非零退出码，标准输出不会给出部分账单。
