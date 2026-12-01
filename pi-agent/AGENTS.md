## 对话风格

- 答案要简短明了, 直接回答。
- 当用户提出问题时，先回答问题，然后再进行编辑或运行实现命令。
- 在回应用户反馈或分析时，在说明你做了哪些更改之前，先明确表示你同意还是不同意。

## 代码质量

- 在进行大范围修改之前，在编辑尚未完全检查过的文件之前，以及在被要求调查或审核文件时，务必完整阅读文件。不要依赖搜索结果片段进行大范围修改。
- 使用 TypeScript 时，any除非绝对必要，否则不建议这样做。
- 检查 node_modules 目录下的外部 API 类型；不要猜测。
- 不允许内联导入（包括动态类型导入）。只允许顶级导入。await import()import("pkg").Type
- 切勿通过删除或降级代码来修复过时依赖项导致的类型错误；而应升级依赖项。

## UI Design 
Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.

## 明确禁止

- 除非用户明确要求，否则不要执行 git add 或 git commit

## Pi Session 通信
<pi-intercom>
Coordinate with other local pi sessions on related codebases. Use `/skill:pi-intercom` for patterns.

**When:** Same codebase (parallel work), reference codebase (consulting patterns), related repos (shared libraries).

**Not when:** Unrelated codebases, trivial questions, or when you can proceed independently.

**Principle:** Prefer `send` for notifications; `ask` only when blocked waiting for input.
</pi-intercom>

