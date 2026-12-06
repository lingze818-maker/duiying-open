# 人设钩子（默认关闭）

公开会话层不包含人格、身份或长期私人记忆文件。

`tools/companion_hook.py` 里的 `persona_blocks()` 返回空列表，`persona_requested()` 恒为假。
配置里的 `api.companion.enabled` 也是 `false`。

要接自己的系统提示，只改这个钩子，不要把私人档案放进仓库。
