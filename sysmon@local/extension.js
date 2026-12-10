import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import Soup from 'gi://Soup';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const SCHEMA_ID = 'org.gnome.shell.extensions.sysmon';
const DEFAULT_INTERVAL = 5;
const DEFAULT_M_K = 1500;
const DEFAULT_NET_MS = 2500;   // 网速默认 2.5 秒
const DEFAULT_WEATHER_CITY = 'Beijing';
const DEFAULT_WEATHER_MIN = 60; // 天气默认 1 小时
const SKIP_IFACES = ['lo', 'docker0'];

const FLOAT_W_FALLBACK = 150;
const FLOAT_H_FALLBACK = 58;

// —— 天气温度 ——
// 城市 / 刷新间隔已做成 GSettings 可配置项
// （weather-city / weather-refresh-min）。
// 数据源：主源为中国天气网（中国气象局官方观测数据，免 key，中文描述），
// 城市名先经其搜索接口换成 9 位城市编码（结果缓存）；
// 主源失败时退回 wttr.in（境外备用源，经纬度优先于城市名）。
const CN_SK_URL = code => `https://d1.weather.com.cn/sk_2d/${code}.html`;
const CN_SEARCH_URL = name =>
    `https://toy1.weather.com.cn/search?cityname=${encodeURIComponent(name)}`;
const CN_REFERER = 'https://www.weather.com.cn/';
const CN_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const WEATHER_URL_TMPL = q => `https://wttr.in/${q}?format=j1`;

// 中文天气描述 → emoji。按数组顺序匹配，越具体的放越前。
const CN_ICONS = [
    [/雷/, '⛈️'],
    [/雨夹雪|雨雪/, '🌨️'],
    [/阵雨/, '🌦️'],
    [/冰雹/, '🌧️'],
    [/雪/, '❄️'],
    [/雨/, '🌧️'],
    [/雾|霾|沙|尘/, '🌫️'],
    [/阴/, '☁️'],
    [/多云/, '⛅'],
    [/晴/, '☀️'],
];

function cnIcon(desc) {
    for (const [re, icon] of CN_ICONS) {
        if (re.test(desc))
            return icon;
    }
    return '🌡️';
}

// 英文天气描述 → [中文, emoji]
const WEATHER_ICONS = {
    'sunny': ['晴', '☀️'], 'clear': ['晴', '☀️'], 'partly cloudy': ['多云', '⛅'],
    'cloudy': ['多云', '☁️'], 'overcast': ['阴', '☁️'], 'mist': ['雾', '🌫️'],
    'fog': ['雾', '🌫️'], 'haze': ['霾', '🌫️'], 'light rain': ['小雨', '🌧️'],
    'light drizzle': ['毛毛雨', '🌦️'], 'moderate rain': ['中雨', '🌧️'],
    'heavy rain': ['大雨', '🌧️'], 'rain': ['雨', '🌧️'], 'showers': ['阵雨', '🌦️'],
    'thunderstorm': ['雷阵雨', '⛈️'], 'snow': ['雪', '❄️'], 'light snow': ['小雪', '🌨️'],
    'moderate snow': ['中雪', '🌨️'], 'heavy snow': ['大雪', '❄️'],
    'sleet': ['雨夹雪', '🌧️'],
    'smoky haze': ['霾', '🌫️'], 'smoky': ['烟霾', '🌫️'], 'patchy rain possible': ['可能有雨', '🌦️'],
    'patchy rain nearby': ['局部有雨', '🌦️'], 'moderate or heavy rain shower': ['强阵雨', '🌧️'],
    'light rain shower': ['小阵雨', '🌦️'], 'freezing fog': ['冻雾', '🌫️'],
    'blowing snow': ['吹雪', '❄️'], 'blizzard': ['暴风雪', '❄️'], 'ice pellets': ['冰粒', '🌧️'],
};

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : null;
    } catch (e) {
        return null;
    }
}

function fmtRate(bytesPerSec, thresholdK) {
    const v = Math.max(0, bytesPerSec);
    const k = v / 1024;
    // 低于 0.5 KiB/s 视为静止，屏蔽无意义的抖动
    if (k < 0.5)
        return '0K';
    // 上传通常很小，若一律按阈值截成 0K 就永远看不到数，所以阈值只用来决定 K / M 单位。
    // 结果串一律不超过 5 个字符（"12.3M" 最宽），超了就往 M 走，保证数值列宽度恒定
    if (k < thresholdK) {
        const txt = k < 10 ? k.toFixed(1) : String(Math.round(k));
        if (txt.length <= 4)
            return `${txt}K`;
    }
    const m = v / 1048576;
    return `${m < 100 ? m.toFixed(1) : Math.round(m)}M`;
}

// 网速数值统一占 5 个字符宽（最宽的是 "12.3M"），用 U+2007 图空格左补：
// 它的宽度正好等于一个数字（实测 13px 字号下都是 10px），补齐后
// 「178K / 14K / 1.2M」在数值列里每一位数字都落在同一列，箭头和 CPU 列也不会左右跳。
const RATE_CHARS = 5;
function padRate(text) {
    const n = RATE_CHARS - text.length;
    return n > 0 ? '\u2007'.repeat(n) + text : text;
}

export default class SysMon extends Extension {
    enable() {
        this._logBuf = '';
        this._tickErrLogged = false;
        this._settingsIds = [];
        this._layoutId = 0;
        this._idleId = 0;
        this._panelFallback = false;
        this._dragMode = 'none';
        this._chromeFallback = false;
        this._float = null;
        this._floatDown = null;
        this._floatDownVal = null;
        this._floatUp = null;
        this._floatUpVal = null;
        this._floatCpu = null;
        this._floatMem = null;
        this._floatSub = null;
        this._indicator = null;
        this._panelLabel = null;
        this._panelUp = null;
        this._panelUpVal = null;
        this._panelDown = null;
        this._panelDownVal = null;
        this._panelCpu = null;
        this._panelMem = null;
        this._panelFallbackLabel = null;
        this._floatTemp = null;

        this._settings = this._loadSettings();
        this._cpu = this._readCpu();

        this._weatherTimer = 0;
        this._weatherSession = null;
        this._weatherText = '';
        this._weatherRetryTimer = 0;
        // 中国天气网城市编码缓存（城市名不变就不重复查）
        this._cityCode = '';
        this._cityCodeCity = '';
        this._sleepSignalId = 0;
        this._sleepProxy = null;

        this._netTimer = 0;
        this._netT = GLib.get_monotonic_time();
        this._net = this._readNet();

        try {
            this._buildFloat();
        } catch (e) {
            this._log(`buildFloat failed: ${e}\n${e.stack ?? ''}`);
            this._panelFallback = true;
            try {
                this._destroyUI();
            } catch (e2) {
                this._log(`cleanup after buildFloat failed: ${e2}`);
            }
        }

        try {
            this._buildPanel(this._panelFallback);
        } catch (e) {
            this._log(`buildPanel failed: ${e}\n${e.stack ?? ''}`);
        }

        this._tick();
        this._restartTimer();
        this._startNetTimer();
        try {
            this._startWeather();
        } catch (e) {
            this._log(`startWeather failed: ${e}\n${e.stack ?? ''}`);
        }
        try {
            this._watchSleep();
        } catch (e) {
            this._log(`watchSleep failed: ${e}`);
        }

        try {
            this._watchSettings();
        } catch (e) {
            this._log(`watchSettings failed: ${e}`);
        }

        try {
            this._layoutId = Main.layoutManager.connect('monitors-changed', () => {
                this._placeFloat();
            });
        } catch (e) {
            this._log(`monitors-changed hook failed: ${e}`);
        }

        const a = this._workArea();
        this._log(`enabled interval=${this._interval()}s panel=${this._panelEnabled()} ` +
            `float=${this._floatEnabled()} drag=${this._dragMode} ` +
            `mount=${this._chromeFallback || 'chrome'} ` +
            `area=${a.x},${a.y} ${a.width}x${a.height} ` +
            `pos=${this._float ? `${Math.round(this._float.x)},${Math.round(this._float.y)}` : '-'} ` +
            `text=${this._floatDown ? this._floatDown.text : '-'}`);
    }

    disable() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (this._netTimer) {
            GLib.source_remove(this._netTimer);
            this._netTimer = 0;
        }
        this._stopWeather();
        if (this._sleepSignalId) {
            try {
                this._sleepProxy?.disconnect?.(this._sleepSignalId);
            } catch (e) {
                // 忽略
            }
            this._sleepSignalId = 0;
        }
        this._sleepProxy = null;
        if (this._idleId) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
        if (this._layoutId) {
            try {
                Main.layoutManager.disconnect(this._layoutId);
            } catch (e) {
                // 忽略
            }
            this._layoutId = 0;
        }
        if (this._settings) {
            for (const id of this._settingsIds) {
                try {
                    this._settings.disconnect(id);
                } catch (e) {
                    // 忽略
                }
            }
            this._settingsIds = [];
        }
        this._destroyUI();
        this._settings = null;
    }

    _log(msg) {
        try {
            const line = `[${new Date().toISOString()}] ${msg}\n`;
            this._logBuf = (this._logBuf ?? '') + line;
            const path = GLib.build_filenamev([GLib.get_user_cache_dir(), 'sysmon.log']);
            GLib.file_set_contents(path, this._logBuf);
        } catch (e) {
            // 日志失败不影响功能
        }
        console.log(`[sysmon] ${msg}`);
    }

    _loadSettings() {
        try {
            const source = Gio.SettingsSchemaSource.new_from_directory(
                this.dir.get_child('schemas').get_path(),
                Gio.SettingsSchemaSource.get_default(), false);
            const schema = source.lookup(SCHEMA_ID, false);
            if (!schema)
                return null;
            return new Gio.Settings({settings_schema: schema});
        } catch (e) {
            this._log(`settings unavailable, using defaults: ${e}`);
            return null;
        }
    }

    _watchSettings() {
        if (!this._settings)
            return;
        const s = this._settings;
        this._settingsIds = [
            s.connect('changed::refresh-interval', () => this._restartTimer()),
            s.connect('changed::floating-opacity', () => this._styleFloat()),
            s.connect('changed::panel-enabled', () => this._rebuild()),
            s.connect('changed::floating-enabled', () => this._rebuild()),
            s.connect('changed::net-refresh-ms', () => this._restartNetTimer()),
            s.connect('changed::panel-font-size', () => this._rebuild()),
            s.connect('changed::weather-enabled', () => this._restartWeather()),
            s.connect('changed::weather-city', () => this._restartWeather()),
            s.connect('changed::weather-refresh-min', () => this._restartWeather()),
            s.connect('changed::weather-refresh-tick', () => this._fetchWeather()),
        ];
    }

    _rebuild() {
        try {
            this._destroyUI();
        } catch (e) {
            this._log(`rebuild destroy failed: ${e}`);
        }
        this._panelFallback = false;
        try {
            this._buildFloat();
        } catch (e) {
            this._log(`rebuild buildFloat failed: ${e}\n${e.stack ?? ''}`);
            this._panelFallback = true;
        }
        try {
            this._buildPanel(this._panelFallback);
        } catch (e) {
            this._log(`rebuild buildPanel failed: ${e}`);
        }
        this._tick();
        // 重建 UI 后温度标签被重置为 '—'，这里把已缓存的天气文本重新写回去
        this._applyWeatherText();
    }

    _bool(key, fallback) {
        try {
            return this._settings ? this._settings.get_boolean(key) : fallback;
        } catch (e) {
            return fallback;
        }
    }

    _int(key, fallback) {
        try {
            return this._settings ? this._settings.get_int(key) : fallback;
        } catch (e) {
            return fallback;
        }
    }

    _str(key, fallback) {
        try {
            return this._settings ? this._settings.get_string(key) : fallback;
        } catch (e) {
            return fallback;
        }
    }

    _panelEnabled() {
        return this._bool('panel-enabled', false);
    }

    _floatEnabled() {
        return this._bool('floating-enabled', true);
    }

    _interval() {
        return Math.max(1, this._int('refresh-interval', DEFAULT_INTERVAL));
    }

    _thresholdK() {
        return Math.max(100, this._int('m-threshold-k', DEFAULT_M_K));
    }

    _opacity() {
        return Math.min(100, Math.max(10, this._int('floating-opacity', 60)));
    }

    _panelFontSize() {
        return Math.min(18, Math.max(8, this._int('panel-font-size', 13)));
    }

    _weatherEnabled() {
        return this._bool('weather-enabled', true);
    }

    _weatherCity() {
        const c = this._str('weather-city', DEFAULT_WEATHER_CITY).trim();
        return c || DEFAULT_WEATHER_CITY;
    }

    // 备用源查询参数：只用城市名（经纬度选项已移除）
    _weatherQuery() {
        return encodeURIComponent(this._weatherCity());
    }

    _weatherIntervalSec() {
        return Math.max(5, this._int('weather-refresh-min', DEFAULT_WEATHER_MIN)) * 60;
    }

    _netIntervalMs() {
        return Math.max(500, this._int('net-refresh-ms', DEFAULT_NET_MS));
    }

    _restartTimer() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, this._interval(), () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // 网速独立刷新（毫秒级，CPU/内存仍按 refresh-interval）
    _startNetTimer() {
        if (this._netTimer)
            return;
        this._netTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._netIntervalMs(), () => {
            try {
                this._tickNet();
            } catch (e) {
                this._log(`tickNet failed: ${e}`);
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _restartNetTimer() {
        if (this._netTimer) {
            GLib.source_remove(this._netTimer);
            this._netTimer = 0;
        }
        this._startNetTimer();
    }

    _destroyUI() {
        if (this._indicator) {
            try {
                this._indicator.destroy();
            } catch (e) {
                // 忽略
            }
            this._indicator = null;
        }
        this._panelLabel = null;
        this._panelUp = null;
        this._panelUpVal = null;
        this._panelDown = null;
        this._panelDownVal = null;
        this._panelCpu = null;
        this._panelMem = null;
        this._panelFallbackLabel = null;

        if (this._float) {
            try {
                Main.layoutManager.removeChrome(this._float);
            } catch (e) {
                // 可能还没挂上 chrome
            }
            try {
                this._float.destroy();
            } catch (e) {
                // 忽略
            }
            this._float = null;
        }
        this._floatDown = null;
        this._floatDownVal = null;
        this._floatUp = null;
        this._floatUpVal = null;
        this._floatCpu = null;
        this._floatMem = null;
        this._floatSub = null;
        this._floatTemp = null;
        this._dragGesture = null;
        this._chromeFallback = false;
    }

    // 三列网格：箭头 | 数值 | CPU/内存。
    // 箭头必须单独占一列：原来「↑ 16K」是一个 label，右对齐后两个数字宽度
    // 不同（16K vs 178K），箭头就被挤得左右错位。拆成独立列后 ↑↓ 永远对齐，
    // 数值右对齐，位数变化时右边界也不动。
    // 注意：这个 GNOME 版本上 St.BoxLayout 的 vertical 属性不生效（实测三只
    // BoxLayout 全被排成横向），所以用 Clutter.GridLayout 显式指定行列。
    // 面板用主题默认字色（浅色面板上彩色看不清），悬浮窗用彩色。
    _buildGrid({netSize = 13, sysSize = 12, gap = 14, colored = true, tempSize = 0} = {}) {
        // 列间距统一 4px（箭头↔数字）；数字↔CPU 的间距靠数值 label 的
        // padding-right 补足。用 padding 而不是 margin，是因为 StWidget 的
        // padding 一定计入 preferred size，margin 在 GridLayout 里不保证生效
        const colGap = 4;
        const layout = new Clutter.GridLayout({column_spacing: colGap, row_spacing: 0});
        const box = new St.Widget({layout_manager: layout});

        const upColor = colored ? 'color: #ffc46b;' : '';
        const downColor = colored ? 'color: #8ecfff;' : '';
        const sysColor = colored ? 'color: rgba(255,255,255,0.85);' : '';
        const padRight = Math.max(2, gap - colGap);
        const netStyle = c => `${c} font-size: ${netSize}px; font-weight: 500;`;
        // 数值列给一个下限宽度（5 字符 ≈ 4×字号；13px 下实测 51px、14px 下 56px），
        // 这样即使字体缺 U+2007、或数值里带小数点导致宽度略窄，列宽也恒定
        const valStyle = c => `${c} padding-right: ${padRight}px; ` +
            `min-width: ${Math.round(netSize * 4)}px; ` +
            `font-size: ${netSize}px; font-weight: 500;`;
        const sysStyle = `${sysColor} font-size: ${sysSize}px; font-weight: 500;`;

        let row = 0;
        let temp = null;
        if (tempSize > 0) {
            temp = new St.Label({
                text: '— °C',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style: `color: #ffffff; font-size: ${tempSize}px; font-weight: 600;`,
            });
            layout.attach(temp, 0, 0, 3, 1);
            row = 1;
        }

        const mk = (text, align, style) => new St.Label({
            text,
            x_align: align,
            y_align: Clutter.ActorAlign.CENTER,
            style,
        });

        // 箭头：右对齐 + 同字号，↑↓ 字符宽度一致，两行必然对齐
        const up = mk('↑', Clutter.ActorAlign.END, netStyle(upColor));
        const down = mk('↓', Clutter.ActorAlign.END, netStyle(downColor));
        // 数值：右对齐，右边留 padding 把 CPU/内存推远；初值也补齐 5 字符宽
        const upVal = mk(padRate('–'), Clutter.ActorAlign.END, valStyle(upColor));
        const downVal = mk(padRate('–'), Clutter.ActorAlign.END, valStyle(downColor));
        const cpu = mk('CPU –', Clutter.ActorAlign.START, sysStyle);
        const mem = mk('内存 –', Clutter.ActorAlign.START, sysStyle);

        layout.attach(up, 0, row, 1, 1);
        layout.attach(upVal, 1, row, 1, 1);
        layout.attach(cpu, 2, row, 1, 1);
        layout.attach(down, 0, row + 1, 1, 1);
        layout.attach(downVal, 1, row + 1, 1, 1);
        layout.attach(mem, 2, row + 1, 1, 1);

        return {box, up, upVal, down, downVal, cpu, mem, temp};
    }

    _buildPanel(force = false) {
        if ((!this._panelEnabled() && !force) || this._indicator)
            return;

        this._indicator = new PanelMenu.Button(0.0, 'System Monitor', true);
        try {
            const fs = this._panelFontSize();
            const grid = this._buildGrid({netSize: fs, sysSize: fs, gap: 12, colored: false});
            const bin = new St.Bin({
                child: grid.box,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style: 'padding: 0 10px;',
            });
            // 两行文字每行约 1.55×字号；按钮得跟着长高，否则胶囊比文字矮一截
            // （面板 48px，所以封顶 46px）
            const h = Math.min(46, Math.round(fs * 1.55) * 2 + 6);
            this._indicator.set_style(`height: ${h}px;`);
            this._panelLabel = grid.box;
            this._panelUp = grid.up;
            this._panelUpVal = grid.upVal;
            this._panelDown = grid.down;
            this._panelDownVal = grid.downVal;
            this._panelCpu = grid.cpu;
            this._panelMem = grid.mem;
            this._indicator.add_child(bin);
            this._log('panel: 3-column grid (arrow | net | cpu+mem)');
            this._logGeometry('panel', grid);
        } catch (e) {
            // 网格建不出来就退回原来的一行文本，至少面板还在
            this._log(`panel grid failed, fallback to one line: ${e}\n${e.stack ?? ''}`);
            this._panelLabel = null;
            this._panelUp = null;
            this._panelUpVal = null;
            this._panelDown = null;
            this._panelDownVal = null;
            this._panelCpu = null;
            this._panelMem = null;
            this._panelFallbackLabel = new St.Label({
                text: 'CPU –  内存 –  ↑ –  ↓ –',
                y_align: Clutter.ActorAlign.CENTER,
                style: 'padding: 0 10px;',
            });
            this._indicator.add_child(this._panelFallbackLabel);
        }

        try {
            Main.panel.addToStatusArea('sysmon', this._indicator);
        } catch (e) {
            this._log(`addToStatusArea failed: ${e}`);
            const box = Main.panel._rightBox ?? Main.panel.statusArea;
            if (box && typeof box.insert_child_at_index === 'function')
                box.insert_child_at_index(this._indicator, 0);
        }
    }

    // 一次性把实际布局打出来，便于确认两行两列真的排开了
    _logGeometry(tag, grid) {
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            try {
                const d = a => a ? `${Math.round(a.x)},${Math.round(a.y)} ` +
                    `${Math.round(a.width)}x${Math.round(a.height)}` : '-';
                this._log(`${tag} geom: box=${d(grid.box)} up=[${d(grid.up)}] ` +
                    `upVal=[${d(grid.upVal)}] down=[${d(grid.down)}] ` +
                    `downVal=[${d(grid.downVal)}] cpu=[${d(grid.cpu)}] ` +
                    `mem=[${d(grid.mem)}]`);
            } catch (e) {
                this._log(`${tag} geom failed: ${e}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _buildFloat() {
        if (!this._floatEnabled() || this._float)
            return;

        // 第一行温度，下面三列：箭头 | 网速数值 | CPU / 内存
        const grid = this._buildGrid({
            netSize: 14, sysSize: 13, gap: 14, tempSize: 16,
        });

        // 用 St.Bin 包一层，好让主题 padding / 圆角 / 背景正常生效
        const box = new St.Bin({
            child: grid.box,
            reactive: true,
            track_hover: true,
            can_focus: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._log('float: 3-column grid (arrow | net | cpu+mem)');
        this._logGeometry('float', grid);

        this._float = box;
        this._floatDown = grid.down;
        this._floatDownVal = grid.downVal;
        this._floatUp = grid.up;
        this._floatUpVal = grid.upVal;
        this._floatCpu = grid.cpu;
        this._floatMem = grid.mem;
        this._floatTemp = grid.temp;
        this._styleFloat();

        // 先把拖拽挂好，再上 chrome；addChrome 若中途失败，改用 uiGroup 兜底，
        // 不让挂载问题连带拖拽和刷新一起失效
        try {
            this._makeDraggable(box);
        } catch (e) {
            this._log(`makeDraggable failed: ${e}`);
        }

        // 挂载路径三级兜底：addChrome → addTopChrome → uiGroup。
        // 任何一级失败都不能影响后面的定位、刷新（之前正是这里抛异常导致全残）
        const params = {
            affectsInputRegion: true,
            affectsStruts: false,
            trackFullscreen: true,
        };
        let mounted = false;
        try {
            Main.layoutManager.addChrome(box, params);
            mounted = true;
        } catch (e) {
            // addChrome 可能因不识别 affectsInputRegion 报错，但组件已挂载
            if (box.get_parent()) {
                mounted = true;
                this._chromeFallback = 'chrome-partial';
            } else {
                this._log(`addChrome failed: ${e}`);
            }
        }
        if (!mounted && box.get_parent()) {
            // addChrome 中途抛异常，但组件其实已经挂上去了：当作成功，继续往下走
            this._log('addChrome threw but actor is parented, continuing');
            mounted = true;
            this._chromeFallback = 'chrome-partial';
        }
        if (!mounted) {
            try {
                Main.layoutManager.addTopChrome(box, params);
                mounted = true;
                this._chromeFallback = 'topChrome';
            } catch (e) {
                this._log(`addTopChrome failed: ${e}`);
            }
        }
        if (!mounted) {
            try {
                Main.layoutManager.uiGroup.add_child(box);
                mounted = true;
                this._chromeFallback = 'uiGroup';
            } catch (e) {
                this._log(`uiGroup fallback failed: ${e}`);
                throw e;
            }
        }

        // 等一帧拿到真实尺寸后再定位，同时补一次刷新确保数字落地
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleId = 0;
            try {
                this._placeFloat();
                this._tick();
            } catch (e) {
                this._log(`post-place failed: ${e}\n${e.stack ?? ''}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _styleFloat() {
        if (!this._float)
            return;
        const a = (this._opacity() / 100).toFixed(2);
        this._float.set_style(
            `background-color: rgba(22, 24, 28, ${a});` +
            'border-radius: 12px;' +
            'padding: 6px 16px;' +
            'border: 1px solid rgba(255, 255, 255, 0.12);');
    }

    _workArea() {
        // 优先工作区（避开面板），拿不到再用整块屏幕，最后兜底
        try {
            const idx = Main.layoutManager.primaryIndex ?? 0;
            const a = Main.layoutManager.getWorkAreaForMonitor(idx);
            if (a && a.width > 0 && a.height > 0)
                return a;
        } catch (e) {
            // 继续尝试下一种
        }

        try {
            const m = Main.layoutManager.primaryMonitor;
            if (m && m.width > 0 && m.height > 0)
                return m;
        } catch (e) {
            // 继续兜底
        }

        return {x: 0, y: 0, width: global.stage.width || 1920, height: global.stage.height || 1080};
    }

    _floatSize() {
        if (!this._float)
            return [FLOAT_W_FALLBACK, FLOAT_H_FALLBACK];
        const w = this._float.width || 0;
        const h = this._float.height || 0;
        return [w > 20 ? w : FLOAT_W_FALLBACK, h > 10 ? h : FLOAT_H_FALLBACK];
    }

    _placeFloat() {
        if (!this._float)
            return;

        const area = this._workArea();
        const [ww, wh] = this._floatSize();

        let x = this._int('floating-x', -1);
        let y = this._int('floating-y', -1);

        if (x < 0 || y < 0) {
            x = area.x + area.width - ww - 24;
            y = area.y + 24;
        }

        const [cx, cy] = this._clamp(x, y, ww, wh);
        this._float.set_position(Math.round(cx), Math.round(cy));
    }

    _clamp(x, y, w, h) {
        const area = this._workArea();
        const maxX = area.x + Math.max(0, area.width - w);
        const maxY = area.y + Math.max(0, area.height - h);
        return [
            Math.min(Math.max(area.x, x), maxX),
            Math.min(Math.max(area.y, y), maxY),
        ];
    }

    _persistPos() {
        if (!this._float || !this._settings)
            return;
        const [w, h] = this._floatSize();
        const [x, y] = this._clamp(this._float.x, this._float.y, w, h);
        this._float.set_position(Math.round(x), Math.round(y));
        try {
            this._settings.set_int('floating-x', Math.round(x));
            this._settings.set_int('floating-y', Math.round(y));
        } catch (e) {
            this._log(`persist position failed: ${e}`);
        }
    }

    _makeDraggable(actor) {
        // 事件信号是最老最稳的路径，先试；不可用再退到 DragGesture
        if (this._dragBySignals(actor)) {
            this._dragMode = 'signals';
            return;
        }
        if (this._dragByGesture(actor)) {
            this._dragMode = 'gesture';
            return;
        }
        this._dragMode = 'none';
        this._log('拖拽未能挂载：两条路径都不可用');
    }

    _dragBySignals(actor) {
        let offX = 0;
        let offY = 0;
        let dragging = false;

        try {
            actor.connect('button-press-event', (a, event) => {
                if (event.get_button() !== 1)
                    return Clutter.EVENT_PROPAGATE;
                const [px, py] = event.get_coords();
                offX = px - a.x;
                offY = py - a.y;
                dragging = true;
                return Clutter.EVENT_STOP;
            });
        } catch (e) {
            this._log(`button-press-event 不可用: ${e}`);
            return false;
        }

        try {
            actor.connect('motion-event', (a, event) => {
                if (!dragging)
                    return Clutter.EVENT_PROPAGATE;
                const [px, py] = event.get_coords();
                a.set_position(Math.round(px - offX), Math.round(py - offY));
                return Clutter.EVENT_STOP;
            });
        } catch (e) {
            this._log(`motion-event 不可用: ${e}`);
        }

        try {
            actor.connect('button-release-event', (a, event) => {
                if (!dragging)
                    return Clutter.EVENT_PROPAGATE;
                dragging = false;
                this._persistPos();
                return Clutter.EVENT_STOP;
            });
        } catch (e) {
            this._log(`button-release-event 不可用: ${e}`);
        }

        return true;
    }

    _dragByGesture(actor) {
        let gesture = null;
        try {
            if (typeof Clutter.DragGesture !== 'function')
                return false;

            gesture = new Clutter.DragGesture({drag_threshold: 2});
            let sx = 0;
            let sy = 0;

            gesture.connect('drag-begin', () => {
                sx = actor.x;
                sy = actor.y;
            });
            gesture.connect('drag-progress', (g, dx, dy) => {
                actor.set_position(Math.round(sx + dx), Math.round(sy + dy));
            });
            gesture.connect('drag-end', () => this._persistPos());

            actor.add_action(gesture);
            this._dragGesture = gesture;
            return true;
        } catch (e) {
            this._log(`DragGesture 不可用: ${e}`);
            this._dragGesture = null;
            return false;
        }
    }

    _readCpu() {
        const txt = readText('/proc/stat');
        if (!txt)
            return null;
        const f = txt.split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
        const idle = (f[3] || 0) + (f[4] || 0);
        const total = f.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
        return {idle, total};
    }

    _readMem() {
        const txt = readText('/proc/meminfo');
        if (!txt)
            return null;
        const get = k => {
            const m = txt.match(new RegExp(`^${k}:\\s+(\\d+) kB`, 'm'));
            return m ? Number(m[1]) : 0;
        };
        const total = get('MemTotal');
        if (!total)
            return null;
        return {total, used: total - get('MemAvailable')};
    }

    _readNet() {
        const txt = readText('/proc/net/dev');
        if (!txt)
            return {rx: 0, tx: 0};
        let rx = 0, tx = 0;
        for (const line of txt.split('\n').slice(2)) {
            const p = line.trim().split(/[:\s]+/);
            if (p.length < 10 || SKIP_IFACES.includes(p[0]))
                continue;
            rx += Number(p[1]) || 0;
            tx += Number(p[9]) || 0;
        }
        return {rx, tx};
    }

    // —— 天气 ——
    _startWeather() {
        if (!this._weatherEnabled()) {
            this._weatherText = '';
            this._applyWeatherText();
            return;
        }
        try {
            if (!this._weatherSession) {
                this._weatherSession = new Soup.Session({
                    user_agent: 'Mozilla/5.0 (X11; Linux x86_64) sysmon-weather',
                    timeout: 10,
                });
            }
            this._log('weather: session created');
        } catch (e) {
            this._log(`weather: session create failed: ${e}`);
            return;
        }
        this._fetchWeather();
        if (this._weatherTimer) {
            GLib.source_remove(this._weatherTimer);
            this._weatherTimer = 0;
        }
        this._weatherTimer = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, this._weatherIntervalSec(), () => {
                this._fetchWeather();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _restartWeather() {
        this._stopWeather();
        this._startWeather();
    }

    _stopWeather() {
        if (this._weatherTimer) {
            GLib.source_remove(this._weatherTimer);
            this._weatherTimer = 0;
        }
        if (this._weatherRetryTimer) {
            GLib.source_remove(this._weatherRetryTimer);
            this._weatherRetryTimer = 0;
        }
        if (this._weatherSession) {
            try {
                this._weatherSession.abort();
            } catch (e) {
                // 忽略
            }
            this._weatherSession = null;
        }
    }

    // 监听系统休眠/唤醒：唤醒后立即重新拉一次天气（休眠期间定时器会失效）
    _watchSleep() {
        if (this._sleepSignalId)
            return;
        try {
            const ifaceXml = `<node>
              <interface name="org.freedesktop.login1.Manager">
                <signal name="PrepareForSleep">
                  <arg type="b" name="suspending"/>
                </signal>
              </interface>
            </node>`;
            const ifaceInfo = Gio.DBusNodeInfo.new_for_xml(ifaceXml).interfaces[0];
            this._sleepProxy = Gio.DBusProxy.new_sync(
                Gio.bus_get_sync(Gio.BusType.SYSTEM, null),
                Gio.DBusProxyFlags.NONE,
                ifaceInfo,
                'org.freedesktop.login1',
                '/org/freedesktop/login1',
                'org.freedesktop.login1.Manager',
                null);
            this._sleepSignalId = this._sleepProxy.connect('g-signal', (proxy, sender, name, params) => {
                if (name !== 'PrepareForSleep')
                    return;
                const suspending = params.deep_unpack()[0];
                if (!suspending) {
                    this._log('weather: system resumed, refetching');
                    this._fetchWeather();
                }
            });
            this._log('weather: sleep watcher attached');
        } catch (e) {
            this._log(`watchSleep connect failed: ${e}`);
        }
    }

    // 入口：先用中国天气网（国内源），拿不到再退回 wttr.in
    _fetchWeather() {
        if (!this._weatherSession || !this._weatherEnabled())
            return;
        this._resolveCityCode(code => {
            if (!this._weatherSession || !this._weatherEnabled())
                return;
            if (code)
                this._fetchCnWeather(code);
            else
                this._fetchWttrWeather();
        });
    }

    // 城市名 → 中国天气网 9 位城市编码（如青岛 101120201），结果缓存
    _resolveCityCode(cb) {
        const city = this._weatherCity();
        if (this._cityCode && this._cityCodeCity === city) {
            cb(this._cityCode);
            return;
        }
        let msg;
        try {
            msg = Soup.Message.new('GET', CN_SEARCH_URL(city));
            msg.request_headers.append('Referer', CN_REFERER);
            msg.request_headers.append('User-Agent', CN_UA);
        } catch (e) {
            this._log(`weather: city search build failed: ${e}`);
            cb('');
            return;
        }
        try {
            this._weatherSession.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null,
                (sess, result) => {
                    let bytes = null;
                    try {
                        bytes = sess.send_and_read_finish(result);
                    } catch (e) {
                        this._log(`weather: city search failed: ${e}`);
                        cb('');
                        return;
                    }
                    try {
                        const text = new TextDecoder().decode(bytes.get_data());
                        const m = text.match(/"ref":"(\d{9}[0-9A-Z]*)~/);
                        if (!m) {
                            this._log(`weather: no city code for "${city}"`);
                            cb('');
                            return;
                        }
                        this._cityCode = m[1];
                        this._cityCodeCity = city;
                        this._log(`weather: city "${city}" -> ${this._cityCode}`);
                        cb(this._cityCode);
                    } catch (e) {
                        this._log(`weather: city search parse failed: ${e}`);
                        cb('');
                    }
                });
        } catch (e) {
            this._log(`weather: city search send failed: ${e}`);
            cb('');
        }
    }

    _fetchCnWeather(code) {
        let msg;
        try {
            msg = Soup.Message.new('GET', CN_SK_URL(code));
            msg.request_headers.append('Referer', CN_REFERER);
            msg.request_headers.append('User-Agent', CN_UA);
        } catch (e) {
            this._log(`weather: cn request build failed: ${e}`);
            this._fetchWttrWeather();
            return;
        }
        try {
            this._weatherSession.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null,
                (sess, result) => {
                    let bytes = null;
                    try {
                        bytes = sess.send_and_read_finish(result);
                    } catch (e) {
                        this._log(`weather: cn fetch failed: ${e} | status=${msg.statusCode}`);
                        this._fetchWttrWeather();
                        return;
                    }
                    try {
                        this._onCnResponse(bytes);
                    } catch (e) {
                        this._log(`weather: cn parse failed: ${e}`);
                        this._fetchWttrWeather();
                    }
                });
        } catch (e) {
            this._log(`weather: cn send failed: ${e}`);
            this._fetchWttrWeather();
        }
    }

    // 响应形如：var dataSK={"cityname":"青岛","temp":"15.1","weather":"多云",...}
    _onCnResponse(bytes) {
        if (!bytes)
            throw new Error('empty body');
        const text = new TextDecoder().decode(bytes.get_data());
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start < 0 || end <= start)
            throw new Error('no json body (anti-bot?)');
        const d = JSON.parse(text.slice(start, end + 1));
        const t = Number(d.temp);
        if (!Number.isFinite(t))
            throw new Error('no temp field');
        const desc = String(d.weather ?? '').trim() || '未知';
        this._weatherText = `${cnIcon(desc)} ${Math.round(t)}° · ${desc}`;
        this._applyWeatherText();
        this._log(`weather: cn ${d.cityname ?? d.city} ${t}° ${desc} ` +
            `@${d.time ?? '?'} rh=${d.SD ?? '?'} aqi=${d.aqi ?? '?'}`);
    }

    _fetchWttrWeather() {
        const url = WEATHER_URL_TMPL(this._weatherQuery());
        try {
            const msg = Soup.Message.new('GET', url);
            this._weatherSession.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null,
                (sess, result) => {
                    let bytes = null;
                    try {
                        bytes = sess.send_and_read_finish(result);
                    } catch (e) {
                        this._log(`weather: finish failed: ${e} | status=${msg.statusCode}`);
                        this._scheduleWeatherRetry();
                        return;
                    }
                    this._log(`weather: got ${bytes.get_size()} bytes, status=${msg.statusCode}`);
                    this._onWeatherResponse(bytes);
                });
        } catch (e) {
            this._log(`weather: request failed: ${e}`);
            this._scheduleWeatherRetry();
        }
    }

    // 请求失败时 60 秒后重试一次，而不是干等一个刷新周期
    _scheduleWeatherRetry() {
        if (this._weatherRetryTimer)
            return;
        this._weatherRetryTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            this._weatherRetryTimer = 0;
            this._fetchWeather();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onWeatherResponse(bytes) {
        try {
            if (!bytes)
                return;
            const text = new TextDecoder().decode(bytes.get_data());
            const body = JSON.parse(text);
            // wttr.in format=j1：current_condition[0].temp_C + weatherDesc[0].value
            const cur = body?.current_condition?.[0];
            const temp = cur?.temp_C;
            const desc = cur?.weatherDesc?.[0]?.value ?? '';
            if (temp === undefined || temp === null) {
                this._log('weather: no temp in response');
                this._scheduleWeatherRetry();
                return;
            }
            const t = Math.round(Number(temp));
            const key = String(desc).toLowerCase().trim();
            const [cond, icon] = WEATHER_ICONS[key] ?? [String(desc).trim() || '', '🌡️'];
            this._weatherText = `${icon} ${t}° · ${cond}`;
            this._applyWeatherText();
            this._log(`weather: updated -> ${this._weatherText}`);
        } catch (e) {
            this._log(`weather: parse failed: ${e}`);
            this._scheduleWeatherRetry();
        }
    }

    _applyWeatherText() {
        if (!this._floatTemp)
            return;
        const target = this._weatherEnabled() ? (this._weatherText || '— °C') : '';
        if (this._floatTemp.text !== target) {
            this._floatTemp.text = target;
            this._floatTemp.visible = this._weatherEnabled();
        }
    }

    _tick() {
        try {
            this._update();
            this._tickErrLogged = false;
        } catch (e) {
            if (!this._tickErrLogged) {
                this._tickErrLogged = true;
                this._log(`tick failed: ${e}\n${e.stack ?? ''}`);
            }
        }
    }

    _update() {
        // CPU / 内存（按 refresh-interval 刷新）
        let cpuTxt = '–';
        const cpu = this._readCpu();
        if (cpu && this._cpu) {
            const dt = cpu.total - this._cpu.total;
            const di = cpu.idle - this._cpu.idle;
            if (dt > 0)
                cpuTxt = `${Math.min(100, Math.round(100 * (dt - di) / dt))}%`;
        }

        let memTxt = '–';
        const mem = this._readMem();
        if (mem)
            memTxt = `${Math.round(100 * mem.used / mem.total)}%`;

        this._cpu = cpu;
        this._cpuTxt = cpuTxt;
        this._memTxt = memTxt;

        this._renderLabels();
    }

    // 网速独立刷新：2.5 秒一次
    _tickNet() {
        const now = GLib.get_monotonic_time();
        const secs = Math.max(0.05, (now - this._netT) / 1e6);

        let downTxt = '–';
        let upTxt = '–';
        const net = this._readNet();
        if (this._net) {
            const thr = this._thresholdK();
            downTxt = fmtRate((net.rx - this._net.rx) / secs, thr);
            upTxt = fmtRate((net.tx - this._net.tx) / secs, thr);
        }

        this._net = net;
        this._netT = now;
        this._downTxt = downTxt;
        this._upTxt = upTxt;

        this._renderLabels();
    }

    _setText(label, text) {
        if (label && label.text !== text)
            label.text = text;
    }

    // 三列共用一套渲染：箭头固定不动，数值和 CPU/内存各自刷新，谁先到谁刷
    _renderLabels() {
        // 网速数值补齐到固定宽度：位数变化时列宽不变，箭头/CPU 不会左右跳
        const up = padRate(this._upTxt ?? '–');
        const down = padRate(this._downTxt ?? '–');
        const cpu = `CPU ${this._cpuTxt ?? '–'}`;
        const mem = `内存 ${this._memTxt ?? '–'}`;

        for (const l of [this._panelUpVal, this._floatUpVal])
            this._setText(l, up);
        for (const l of [this._panelDownVal, this._floatDownVal])
            this._setText(l, down);
        for (const l of [this._panelCpu, this._floatCpu])
            this._setText(l, cpu);
        for (const l of [this._panelMem, this._floatMem])
            this._setText(l, mem);

        if (this._panelFallbackLabel) {
            this._setText(this._panelFallbackLabel,
                `CPU ${this._cpuTxt ?? '–'}  内存 ${this._memTxt ?? '–'}  ` +
                `↑ ${this._upTxt ?? '–'}  ↓ ${this._downTxt ?? '–'}`);
        }
    }
}
