// 侧边栏行为：点击工具栏图标时，把查询界面打开为停靠在浏览器一侧的侧边栏
// （全高、不会点别处就消失），而不是浮动弹窗。
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})
