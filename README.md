# dsh-agent-watchdog

Watchdog 的进展判据：机制只送度量与事实，verdict 只能由模型下——结构上不给机械答案。

## 工具

| 工具 | 作用 |
|---|---|
| `watchdog_probe` | 采集进展相关的可核读数与事实 |
| `watchdog_verdict` | 由模型显式记录裁决 |
| `watchdog_verdicts` | 回看已有裁决 |

这是一个早期原型插件；它不替主体决定进展是否合格，也不把阈值写成自动裁决。

## 开发

```bash
npm install
npm run build
npm test
```

## License

MIT © 2026 jonah791
