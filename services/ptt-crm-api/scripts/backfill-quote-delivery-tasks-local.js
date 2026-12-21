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
var pg_1 = require("pg");
var quote_delivery_tasks_pg_util_1 = require("../src/leads-contract/quote-delivery-tasks-pg.util");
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
function assertLocalDatabaseUrl(raw) {
    var host = '';
    try {
        host = new URL(raw.replace(/^postgres(ql)?:/i, 'http:')).hostname.toLowerCase();
    }
    catch (_a) {
        throw new Error('refuse: database URL is not local');
    }
    if (host !== '127.0.0.1' && host !== 'localhost') {
        throw new Error('refuse: not local');
    }
}
function main() {
    return __awaiter(this, void 0, void 0, function () {
        var dbUrl, pool, startedAt, signedAtStamped, inserted, skipped, candidates, leads, errors, rows, _i, rows_1, row, client, result, err_1, message;
        return __generator(this, function (_a) {
            switch (_a.label) {
                case 0:
                    loadDotEnvFile();
                    dbUrl = String(process.env.DATABASE_URL || process.env.PTT_DATABASE_URL || '').trim();
                    if (!dbUrl) {
                        process.stderr.write('DATABASE_URL / PTT_DATABASE_URL missing\n');
                        process.exit(1);
                    }
                    assertLocalDatabaseUrl(dbUrl);
                    pool = new pg_1.Pool({ connectionString: dbUrl });
                    startedAt = new Date();
                    signedAtStamped = 0;
                    inserted = 0;
                    skipped = 0;
                    candidates = 0;
                    leads = 0;
                    errors = 0;
                    _a.label = 1;
                case 1:
                    _a.trys.push([1, , 15, 17]);
                    return [4 /*yield*/, (0, quote_delivery_tasks_pg_util_1.listTrienKhaiLeadsForTaskBackfill)(pool)];
                case 2:
                    rows = _a.sent();
                    leads = rows.length;
                    process.stdout.write("trien_khai leads: ".concat(leads, "\n"));
                    _i = 0, rows_1 = rows;
                    _a.label = 3;
                case 3:
                    if (!(_i < rows_1.length)) return [3 /*break*/, 14];
                    row = rows_1[_i];
                    return [4 /*yield*/, pool.connect()];
                case 4:
                    client = _a.sent();
                    _a.label = 5;
                case 5:
                    _a.trys.push([5, 10, 12, 13]);
                    return [4 /*yield*/, client.query('BEGIN')];
                case 6:
                    _a.sent();
                    return [4 /*yield*/, (0, quote_delivery_tasks_pg_util_1.ensureContractSignedAt)(client, row.presales_id, startedAt)];
                case 7:
                    if (_a.sent()) {
                        signedAtStamped += 1;
                    }
                    return [4 /*yield*/, (0, quote_delivery_tasks_pg_util_1.seedQuoteDeliveryTasks)(client, {
                            leadId: row.lead_id,
                            lifecycleId: row.lifecycle_id,
                            presalesId: row.presales_id,
                            assignedAm: row.assigned_am,
                            startedAt: startedAt.toISOString(),
                        })];
                case 8:
                    result = _a.sent();
                    inserted += result.inserted;
                    skipped += result.skipped;
                    candidates += result.total_candidates;
                    return [4 /*yield*/, client.query('COMMIT')];
                case 9:
                    _a.sent();
                    process.stdout.write("lead ".concat(row.lead_id, ": inserted=").concat(result.inserted, " skipped=").concat(result.skipped, " candidates=").concat(result.total_candidates, "\n"));
                    return [3 /*break*/, 13];
                case 10:
                    err_1 = _a.sent();
                    return [4 /*yield*/, client.query('ROLLBACK')];
                case 11:
                    _a.sent();
                    errors += 1;
                    message = err_1 instanceof Error ? err_1.message : String(err_1);
                    process.stderr.write("lead ".concat(row.lead_id, ": ").concat(message, "\n"));
                    return [3 /*break*/, 13];
                case 12:
                    client.release();
                    return [7 /*endfinally*/];
                case 13:
                    _i++;
                    return [3 /*break*/, 3];
                case 14: return [3 /*break*/, 17];
                case 15: return [4 /*yield*/, pool.end()];
                case 16:
                    _a.sent();
                    return [7 /*endfinally*/];
                case 17:
                    process.stdout.write("done: leads=".concat(leads, " signed_at_stamped=").concat(signedAtStamped, " inserted=").concat(inserted, " skipped=").concat(skipped, " candidates=").concat(candidates, " errors=").concat(errors, "\n"));
                    if (errors > 0)
                        process.exitCode = 1;
                    return [2 /*return*/];
            }
        });
    });
}
void main().catch(function (err) {
    var message = err instanceof Error ? err.message : String(err);
    process.stderr.write("".concat(message, "\n"));
    process.exit(1);
});
