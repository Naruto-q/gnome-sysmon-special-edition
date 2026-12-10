import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const SCHEMA_ID = 'org.gnome.shell.extensions.sysmon';

export default class SysMonPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this._settings();

        // —— 显示方式 ——
        const displayPage = new Adw.PreferencesPage({
            title: '显示',
            icon_name: 'preferences-desktop-display-symbolic',
        });
        window.add(displayPage);

        const display = new Adw.PreferencesGroup({title: '显示方式'});
        displayPage.add(display);
        display.add(this._switch(settings, 'floating-enabled', '悬浮窗',
            '在桌面上显示可拖拽的悬浮窗'));
        display.add(this._switch(settings, 'panel-enabled', '顶栏标签',
            '在顶栏状态区显示一行文字'));

        // —— 外观 ——
        const lookPage = new Adw.PreferencesPage({
            title: '外观',
            icon_name: 'applications-graphics-symbolic',
        });
        window.add(lookPage);

        const look = new Adw.PreferencesGroup({title: '悬浮窗外观'});
        lookPage.add(look);

        const opacity = new Adw.SpinRow({
            title: '背景不透明度',
            subtitle: '百分比，10 – 100，越小越透明',
            adjustment: new Gtk.Adjustment({lower: 10, upper: 100, step_increment: 5}),
        });
        if (settings)
            settings.bind('floating-opacity', opacity, 'value', Gio.SettingsBindFlags.DEFAULT);
        look.add(opacity);

        const reset = new Adw.ActionRow({
            title: '重置位置',
            subtitle: '把悬浮窗挪回右上角',
        });
        const resetBtn = new Gtk.Button({
            label: '重置',
            valign: Gtk.Align.CENTER,
        });
        resetBtn.add_css_class('flat');
        resetBtn.connect('clicked', () => {
            if (!settings)
                return;
            settings.set_int('floating-x', -1);
            settings.set_int('floating-y', -1);
            reset.subtitle = '已重置，重新启用扩展后生效';
        });
        reset.add_suffix(resetBtn);
        look.add(reset);

        // —— 采样 ——
        const perfPage = new Adw.PreferencesPage({
            title: '采样',
            icon_name: 'speedometer-symbolic',
        });
        window.add(perfPage);

        const cpu = new Adw.PreferencesGroup({title: '系统数据'});
        perfPage.add(cpu);

        const interval = new Adw.SpinRow({
            title: 'CPU / 内存刷新间隔',
            subtitle: '秒，1 – 60',
            adjustment: new Gtk.Adjustment({lower: 1, upper: 60, step_increment: 1}),
        });
        if (settings)
            settings.bind('refresh-interval', interval, 'value', Gio.SettingsBindFlags.DEFAULT);
        cpu.add(interval);

        const net = new Adw.PreferencesGroup({title: '网速'});
        perfPage.add(net);

        const netMs = new Adw.SpinRow({
            title: '网速刷新间隔',
            subtitle: '毫秒，500 – 10000（默认 2500 = 2.5 秒）',
            adjustment: new Gtk.Adjustment({lower: 500, upper: 10000, step_increment: 250}),
        });
        if (settings)
            settings.bind('net-refresh-ms', netMs, 'value', Gio.SettingsBindFlags.DEFAULT);
        net.add(netMs);

        const thr = new Adw.SpinRow({
            title: 'K / M 单位分界',
            subtitle: '速率低于此值（KiB/s）用 K，超过用 M',
            adjustment: new Gtk.Adjustment({lower: 100, upper: 102400, step_increment: 100}),
        });
        if (settings)
            settings.bind('m-threshold-k', thr, 'value', Gio.SettingsBindFlags.DEFAULT);
        net.add(thr);

        // —— 天气 ——
        const weatherPage = new Adw.PreferencesPage({
            title: '天气',
            icon_name: 'weather-clear-symbolic',
        });
        window.add(weatherPage);

        const weather = new Adw.PreferencesGroup({title: '天气温度'});
        weatherPage.add(weather);
        weather.add(this._switch(settings, 'weather-enabled', '显示天气',
            '在悬浮窗顶部显示本地温度和天气'));

        // 立即刷新按钮：自增 weather-refresh-tick，扩展监听到变化就重新拉天气
        const refreshRow = new Adw.ActionRow({
            title: '立即刷新天气',
            subtitle: '手动触发一次天气数据拉取',
        });
        const refreshBtn = new Gtk.Button({
            label: '刷新',
            valign: Gtk.Align.CENTER,
        });
        refreshBtn.add_css_class('suggested-action');
        refreshBtn.connect('clicked', () => {
            if (!settings)
                return;
            const tick = settings.get_int('weather-refresh-tick');
            settings.set_int('weather-refresh-tick', tick + 1);
            refreshRow.subtitle = '已触发刷新';
            // 1.5 秒后恢复提示
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
                refreshRow.subtitle = '手动触发一次天气数据拉取';
                return GLib.SOURCE_REMOVE;
            });
        });
        refreshRow.add_suffix(refreshBtn);
        weather.add(refreshRow);

        const city = new Adw.EntryRow({
            title: '城市（中文或拼音，如 青岛 / Qingdao）',
        });
        if (settings) {
            city.set_text(settings.get_string('weather-city'));
            city.connect('changed', () => {
                const v = city.get_text().trim();
                if (v)
                    settings.set_string('weather-city', v);
            });
        }
        weather.add(city);

        const weatherMin = new Adw.SpinRow({
            title: '天气刷新间隔',
            subtitle: '分钟，5 – 1440（默认 60 = 1 小时）',
            adjustment: new Gtk.Adjustment({lower: 5, upper: 1440, step_increment: 5}),
        });
        if (settings)
            settings.bind('weather-refresh-min', weatherMin, 'value', Gio.SettingsBindFlags.DEFAULT);
        weather.add(weatherMin);
    }

    _switch(settings, key, title, subtitle) {
        const row = new Adw.SwitchRow({title, subtitle});
        if (settings)
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _settings() {
        try {
            const source = Gio.SettingsSchemaSource.new_from_directory(
                this.dir.get_child('schemas').get_path(),
                Gio.SettingsSchemaSource.get_default(), false);
            const schema = source.lookup(SCHEMA_ID, false);
            if (!schema)
                return null;
            return new Gio.Settings({settings_schema: schema});
        } catch (e) {
            console.error(`[sysmon] prefs settings unavailable: ${e}`);
            return null;
        }
    }
}
