'use strict';

/* Regression for the surround-policy switch: the TV app caches the
 * /api/probe routing verdict (direct vs transcode) per file for the app
 * session. That verdict depends on the live surround policy, so changing it
 * in the server-settings picker must drop the cache; otherwise replaying the
 * same file keeps the old route (direct play under the old policy) and never
 * reaches the server's new-policy stream. */

var assert = require('assert');
var test = require('node:test');
var fs = require('fs');
var vm = require('vm');
var path = require('path');
var I18n = require('./helpers/i18n.js');

var SRC = fs.readFileSync(
    path.join(__dirname, '../../tizen-app/js/server.js'), 'utf8');

var SERVER = 'http://192.168.1.20:8200';
var STREAM = 'http://127.0.0.1:8127/smb/stream?path=';

function loadServer(opts) {
    opts = opts || {};
    var store = { vlctv_server_v1: JSON.stringify({ url: SERVER, token: 'tok', name: 'box', api: 4 }) };
    var settings = { smartRouting: true, localRelay: false };
    var requests = [];
    var configPosts = [];
    var policy = opts.initialPolicy || 'off';
    var pickerCb = null;
    var pickerOptions = null;
    var surroundHandler = null;

    function FakeXHR() {}
    FakeXHR.prototype.open = function (method, url) { this.method = method; this.url = url; };
    FakeXHR.prototype.setRequestHeader = function () {};
    FakeXHR.prototype.send = function (body) {
        var self = this;
        function respond(status, obj) {
            self.readyState = 4;
            self.status = status;
            self.responseText = JSON.stringify(obj);
            self.onreadystatechange();
        }
        if (this.url.indexOf('/api/hello') >= 0) {
            return respond(200, { app: 'vlc-tv-transcode', api: 4 });
        }
        if (this.url.indexOf('/api/config') >= 0) {
            if (this.method === 'POST') {
                var patch = JSON.parse(body || '{}');
                configPosts.push(patch);
                if (patch.surround) policy = patch.surround;
                return respond(200, { ok: true });
            }
            return respond(200, { surround: policy, local_relay: false });
        }
        if (this.url.indexOf('/api/probe') >= 0) {
            requests.push(this.url);
            // The box re-decides from its cached media info + live policy.
            var direct = policy === 'off';
            return respond(200, {
                direct: direct,
                reason: direct ? 'remux only' : 'copy video, transcode audio aac→' + policy,
                video: 'h264', audio: 'aac', audioChannels: 6
            });
        }
        if (this.url.indexOf('/api/status') >= 0) {
            return respond(200, { token: 'tok', localRelay: false });
        }
        respond(404, {});
    };

    var surroundBtn = {
        textContent: '',
        addEventListener: function (ev, fn) { if (ev === 'click') surroundHandler = fn; }
    };
    function genericEl() {
        return {
            textContent: '', value: '', checked: false,
            addEventListener: function () {},
            classList: { add: function () {}, remove: function () {} }
        };
    }

    var win = {
        VlcApp: {
            openPicker: function (title, options, current, cb) {
                pickerOptions = options;
                pickerCb = cb;
            }
        }
    };

    var sandbox = {
        module: { exports: {} },
        Settings: { get: function (k) { return settings[k]; }, set: function (k, v) { settings[k] = v; } },
        I18n: I18n,
        UI: { toast: function () {} },
        Browser: { listRoots: function (cb) { cb(null, []); } },
        SMB: {
            ensureService: function (cb) { cb(null); },
            streamUrl: function (p) { return STREAM + encodeURIComponent(p); },
            ensureConnected: function (srv, cb) { cb(null); }
        },
        localStorage: {
            getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
            setItem: function (k, v) { store[k] = String(v); },
            removeItem: function (k) { delete store[k]; }
        },
        document: {
            readyState: 'complete',
            addEventListener: function () {},
            getElementById: function (id) { return id === 'srv-surround' ? surroundBtn : genericEl(); }
        },
        window: win,
        XMLHttpRequest: FakeXHR
    };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    var TS = sandbox.module.exports;

    return {
        TS: TS,
        requests: requests,
        configPosts: configPosts,
        clickSurround: function () { surroundHandler(); },
        chooseSurround: function (code) { pickerCb(code); },
        pickerOptions: function () { return pickerOptions; },
        resolve: function (uri) {
            var out = null;
            TS.resolvePlaybackUri(uri, function (u, route) { out = { url: u, route: route || null }; });
            assert.ok(out, 'resolver must call back synchronously with these stubs');
            return out;
        }
    };
}

test('clearProbeCache makes the next playback re-probe the same file', function () {
    var t = loadServer({ initialPolicy: 'off' });
    assert.strictEqual(typeof t.TS.clearProbeCache, 'function', 'module exports clearProbeCache');
    var uri = t.TS.playUrl('Movies/a.mkv');

    var first = t.resolve(uri);
    assert.ok(first.url.indexOf(STREAM) === 0, 'off policy probe says direct: ' + first.url);
    t.resolve(uri);
    assert.strictEqual(t.requests.length, 1, 'same file is probed once per app session');

    t.TS.clearProbeCache();
    t.resolve(uri);
    assert.strictEqual(t.requests.length, 2, 'invalidating the cache forces a fresh probe');
});

test('picking AC-3 in the surround settings re-routes the cached file through the server', function () {
    var t = loadServer({ initialPolicy: 'off' });
    var uri = t.TS.playUrl('Movies/a.mkv');

    // Under off the 5.1 AAC file probes direct and plays from the share.
    var before = t.resolve(uri);
    assert.ok(before.url.indexOf(STREAM) === 0, 'before switch: direct route, got ' + before.url);
    assert.strictEqual(t.requests.length, 1);

    // Open the settings picker (the real button wiring) and choose AC-3.
    t.clickSurround();
    // Compare via join: the options array is constructed inside the VM realm,
    // so deepStrictEqual would flag its different Array prototype.
    var codes = t.pickerOptions().map(function (o) { return o.code; }).join(',');
    assert.strictEqual(codes, 'off,eac3,ac3');
    t.chooseSurround('ac3');

    assert.deepStrictEqual(t.configPosts, [{ surround: 'ac3' }], 'the picker POSTs the new policy');
    assert.strictEqual(t.requests.length, 1, 'the config write itself does not probe');

    // Replaying the same file must re-probe (cache invalidated) and now route
    // through the transcode server because the AC-3 decision is non-direct.
    var after = t.resolve(uri);
    assert.strictEqual(t.requests.length, 2, 'replay after switch re-probes');
    assert.ok(after.url.indexOf(SERVER + '/play?') === 0,
        'after switch the file goes through the server stream, got ' + after.url);
    assert.ok(/path=Movies%2Fa\.mkv/.test(after.url), 'the same source path is named: ' + after.url);
});

test('picking Dolby Digital Plus also invalidates the verdict', function () {
    var t = loadServer({ initialPolicy: 'off' });
    var uri = t.TS.playUrl('Movies/b.mkv');
    t.resolve(uri);
    t.clickSurround();
    t.chooseSurround('eac3');
    assert.deepStrictEqual(t.configPosts, [{ surround: 'eac3' }]);
    var after = t.resolve(uri);
    assert.strictEqual(t.requests.length, 2);
    assert.ok(after.url.indexOf(SERVER + '/play?') === 0, 'eac3 switch routes through server');
});
