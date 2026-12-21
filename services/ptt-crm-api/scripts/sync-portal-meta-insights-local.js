"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __generator = (this && this.__generator) || function (thisArg, body) {
    var _ = { label: 0, sent: function() { if (t[0] & 1) throw t[1]; return t[1]; }, trys: [], ops: [] }, f, y, t, g = Object.create((typeof Iterator === "function" ? Iterator : Object).prototype);
    return g.next = verb(0), g["throw"] = verb(1), g["return"] = verb(2), typeof Symbol === "function" && (g[Symbol.iterator] = function() { return this; }), g;
    function verb(n) { return function (v) { return step([n, v]); }; }
    function step(op) {
        if (f) throw new TypeError("Generator is already executing.");
        while (g && (g = 0, op[0] && (_ = 0)), _) try {
            if (f = 1, y && (t = op[0] & 2 ? y["return"] : op[0] ? y["throw"] || ((t = y["return"]) && t.call(y), 0) : y.next) && !(t = t.call(y, op[1])).done) return t;
            if (y = 0, t) op = [op[0] & 2, t.value];
            switch (op[0]) {
                case 0: case 1: t = op; break;
                case 4: _.label++; return { value: op[1], done: false };
                case 5: _.label++; y = op[1]; op = [0]; continue;
                case 7: op = _.ops.pop(); _.trys.pop(); continue;
                default:
                    if (!(t = _.trys, t = t.length > 0 && t[t.length - 1]) && (op[0] === 6 || op[0] === 2)) { _ = 0; continue; }
                    if (op[0] === 3 && (!t || (op[1] > t[0] && op[1] < t[3]))) { _.label = op[1]; break; }
                    if (op[0] === 6 && _.label < t[1]) { _.label = t[1]; t = op; break; }
                    if (t && _.label < t[2]) { _.label = t[2]; _.ops.push(op); break; }
                    if (t[2]) _.ops.pop();
                    _.trys.pop(); continue;
            }
            op = body.call(thisArg, _);
        } catch (e) { op = [6, e]; y = 0; } finally { f = t = 0; }
        if (op[0] & 5) throw op[1]; return { value: op[0] ? op[1] : void 0, done: true };
    }
};
Object.defineProperty(exports, "__esModule", { value: true });
var node_fs_1 = require("node:fs");
var node_path_1 = require("node:path");
var core_1 = require("@nestjs/core");
var app_module_1 = require("../src/app.module");
var portal_meta_insights_service_1 = require("../src/agency/portal-meta-insights.service");
var portal_meta_insights_util_1 = require("../src/agency/portal-meta-insights.util");
function loadDotEnvFile() {
    var path = (0, node_path_1.join)(__dirname, '..', '.env');
    if (!(0, node_fs_1.existsSync)(path))
        return;
    for (var _i = 0, _a = (0, node_fs_1.readFileSync)(path, 'utf8').split(/\r?\n/); _i < _a.length; _i++) {
        var line = _a[_i];
        var t = line.trim();
        if (!t || t.startsWith('#'))
            continue;
        var eq = t.indexOf('=');
        if (eq < 0)
            continue;
        var key = t.slice(0, eq).trim();
        if (process.env[key])
            continue;
        var val = t.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        process.env[key] = val;
    }
}
loadDotEnvFile();
function parseArgs(argv) {
    var account = '';
    var client = '';
    var days = 90;
    for (var i = 2; i < argv.length; i += 1) {
        if (argv[i] === '--account' && argv[i + 1])
            account = argv[++i];
        else if (argv[i] === '--client' && argv[i + 1])
            client = argv[++i];
        else if (argv[i] === '--days' && argv[i + 1])
            days = Number(argv[++i]) || 90;
    }
    if (!account || !client) {
        throw new Error('usage: sync-portal-meta-insights-local.ts --account <id> --client <uuid> [--days 90]');
    }
    return { account: account, client: client, days: days };
}
function main() {
    return __awaiter(this, void 0, void 0, function () {
        var dbUrl, _a, account, client, days, until, since, app, svc, out;
        var _b, _c;
        return __generator(this, function (_d) {
            switch (_d.label) {
                case 0:
                    dbUrl = (_b = process.env.DATABASE_URL) !== null && _b !== void 0 ? _b : '';
                    if (!dbUrl) {
                        process.stderr.write('DATABASE_URL missing\n');
                        process.exit(1);
                    }
                    (0, portal_meta_insights_util_1.assertLocalDatabaseUrl)(dbUrl);
                    _a = parseArgs(process.argv), account = _a.account, client = _a.client, days = _a.days;
                    until = (0, portal_meta_insights_util_1.isoDateOnly)(new Date());
                    since = (0, portal_meta_insights_util_1.addDays)(until, -(days - 1));
                    return [4 /*yield*/, core_1.NestFactory.createApplicationContext(app_module_1.AppModule, { logger: ['error', 'log'] })];
                case 1:
                    app = _d.sent();
                    _d.label = 2;
                case 2:
                    _d.trys.push([2, , 4, 6]);
                    svc = app.get(portal_meta_insights_service_1.PortalMetaInsightsService);
                    return [4 /*yield*/, svc.syncAccount(client, account, { since: since, until: until })];
                case 3:
                    out = _d.sent();
                    process.stdout.write(JSON.stringify({
                        ok: out.ok,
                        account_id: out.account_id,
                        since: out.since,
                        until: out.until,
                        rows: out.rows,
                        last_synced_at: out.last_synced_at,
                        error: (_c = out.error) !== null && _c !== void 0 ? _c : null,
                    }, null, 2) + '\n');
                    process.exitCode = out.ok ? 0 : 1;
                    return [3 /*break*/, 6];
                case 4: return [4 /*yield*/, app.close()];
                case 5:
                    _d.sent();
                    return [7 /*endfinally*/];
                case 6: return [2 /*return*/];
            }
        });
    });
}
void main().catch(function (err) {
    process.stderr.write(String(err instanceof Error ? err.message : err) + '\n');
    process.exit(1);
});
