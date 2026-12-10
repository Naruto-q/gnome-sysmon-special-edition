# sysmon · 特别版（Special Edition）

Linux（GNOME 桌面）系统监控：**两行三列**紧凑布局 —— 箭头 / 网速、CPU / 内存，
面板与可拖拽悬浮窗共用一套网格。本仓库是 [gnome-sysmon](https://github.com/Naruto-q/gnome-sysmon)
的**特别版**，只改显示布局，功能（天气、设置界面、采样逻辑）与原版一致。

![license](https://img.shields.io/badge/license-MIT-blue)
![GNOME%20Shell](https://img.shields.io/badge/GNOME%20Shell-45%20--%2051-4a86cf)
![edition](https://img.shields.io/badge/edition-special-ff6b9d)

```
面板（两行三列）              悬浮窗（温度仍在最上面）
  ↑ 178K   CPU 12%             ☀️ 1° · 晴
  ↓  14K   内存 18%            ↑ 178K   CPU 12%
                               ↓  14K   内存 18%
```

## 特别版改了什么

### 1. 一行变两行三列

原版顶栏是「CPU – 内存 – ↑ – ↓ –」一整条横排。特别版改成网格：

| 列 | 内容 | 对齐 |
|---|---|---|
| 0 | `↑` / `↓` | 右对齐 |
| 1 | 网速数值 | 右对齐 |
| 2 | `CPU x%` / `内存 x%` | 左对齐 |

### 2. 箭头独立成列，严格对齐

这是特别版存在的主要理由。原版把「↑ 16K」当成一个 label 右对齐，
两行数字宽度不同（`16K` vs `178K`）时，右边界一对齐，箭头就被挤得左右错开
（实测错位 14px，肉眼一眼能看出）。

拆成独立列后：↑↓ 同字号同字族、字符宽度一致，右对齐后**永远落在同一垂直线上**；
数值右对齐，位数从 K 涨到 M 时右边界也不抖。

### 3. 网速数值位数恒定

`178K` / `14K` / `3.4K` / `12.3M` 全部补齐到 **5 个字符宽**，用 `U+2007`（figure space，
宽度正好等于一个数字，13px 下实测都是 10px）左补，再给数值列一个
`min-width: 4×字号` 的下限兜底。效果：

```
↑   178K   CPU 12%
↓    14K   内存 18%
```

位数从 2 位涨到 4 位、单位从 K 跳到 M，**箭头、CPU、内存的位置一动不动**，
每一位数字也落在同一列。格式化函数保证输出永远不超过 5 个字符
（K 值超过 4 位就自动改用 M）。

### 4. 面板字号可调，按钮高度自适应

```bash
gsettings set org.gnome.shell.extensions.sysmon panel-font-size 14   # 8–18，默认 13
```

改完即时重建面板，**不用注销**。面板按钮高度按字号自动算
（`round(fs × 1.55) × 2 + 6`，封顶 46px，面板本身 48px），
不会再出现胶囊比两行文字矮、把字裁掉的情况。

### 5. 配色

- 面板：跟随主题字色（浅色面板上用琥珀/亮蓝会看不清）
- 悬浮窗：保留彩色（↑ 琥珀 `#ffc46b`、↓ 亮蓝 `#8ecfff`、CPU/内存 白 85%）

## 要求

| | |
|---|---|
| 桌面环境 | **GNOME**（KDE / XFCE / Cinnamon 等不适用） |
| GNOME Shell | **45 – 51**（实测 50.1 / Wayland） |
| 会话类型 | Wayland 或 X11 均可 |
| 权限 | 普通用户，全程不需要 sudo |

安装脚本只用到 `gsettings`、`glib-compile-schemas`、`python3`，三者均随系统自带，
缺失时会明确提示 `缺少命令 xxx`。

## 安装

```bash
git clone https://github.com/Naruto-q/gnome-sysmon-special-edition.git
bash gnome-sysmon-special-edition/install.sh
```

**装完必须注销重新登录** —— GNOME 45+ 不会热重载扩展代码
（`gnome-extensions disable/enable` 复用同一模块实例，跑的还是旧代码）。

确认安装状态：

```bash
bash gnome-sysmon-special-edition/install.sh --status
```

三行都应是正向结果：`文件：已安装`、`启用列表：已启用`、`运行时：shell 已识别`。
若最后一行显示未识别，说明还没注销重登。

> 与 [gnome-sysmon](https://github.com/Naruto-q/gnome-sysmon) 使用同一个 UUID
> `sysmon@local`，两者**不能共存**，装这个会覆盖原版。

## 使用

- 面板项在顶栏右侧，两行显示；字号用上面的 `panel-font-size` 调
- 悬浮窗默认关闭，在设置里打开后按住左键拖动挪位，位置自动记住
- 打开设置：扩展管理器里点 **System Monitor · 特别版** 的齿轮，或执行
  `gnome-extensions prefs sysmon@local`
- 天气城市支持中文（如 `青岛`）或拼音（如 `Qingdao`）

## 卸载

```bash
bash gnome-sysmon-special-edition/install.sh --uninstall
```

再注销重登，组件即消失。

## 实现备忘（踩过的坑）

- **`St.BoxLayout` 的 `vertical` 在某些 GNOME 版本上存在但被忽略**：
  属性查得到、赋值不报错、日志无警告，但三个 BoxLayout 全被排成横向。
  所以特别版改用 `Clutter.GridLayout` + `layout.attach(child, col, row, 1, 1)` 显式定位。
- **`St.Widget` + GridLayout 不吃主题 padding**，要包一层 `St.Bin`
  （背景、圆角、padding 都设在 Bin 上）。
- 列间距用 `column_spacing` 给箭头↔数字；数字↔CPU 的间距用数值 label 的
  `padding-right` 补足 —— 选 padding 不选 margin，因为 StWidget 的 padding
  一定计入 preferred size，margin 在 ClutterGridLayout 里不保证被算进去。
- 网格构建失败时自动退回一行文本（`CPU – 内存 – ↑ – ↓`），面板项不会直接消失。

## 说明

- CPU / 内存 / 网速直接读本地 `/proc`，**完全离线**；只有天气需要联网，
  两个源都连不上时仅天气不显示，其余指标不受影响
- 天气请求失败会自动重试，休眠唤醒后自动刷新

## License

[MIT](LICENSE)

开发过程中有 AI（DeepSeek）辅助编写，所有代码均经人工审阅并在
GNOME Shell 50.1 / Wayland 实机验证。
