/* =============================================================================
 * WARP订阅管理面板 — 零依赖二维码生成器
 *
 * 实现依据：ISO/IEC 18004（QR Code Model 2）
 *   - 编码模式：Byte 模式（模式指示符 0100），文本按 UTF-8 转字节
 *   - 纠错等级：M（格式信息里纠错等级位 = 00b）
 *   - 版本：1–20 自动选择（容量够用即取最小版本，超出容量抛错）
 *   - 导出：WarpQR.encode(text) -> { version, size, modules }
 *           WarpQR.toSvg(text, options) -> SVG 字符串
 *
 * 约束：无第三方依赖、无 CDN、ES5 风格（var / function），浏览器与 Node 均可加载。
 * 说明：本文件中的数值表均来自 ISO/IEC 18004 标准表格（见各表注释），
 *       代码为独立实现，未复制任何带许可证声明的第三方源码。
 * ========================================================================== */

(function (root) {
    "use strict";

    /* ------------------------------- 常量 ------------------------------- */

    // 纠错等级 M 在格式信息中的 2 位编码（L=01, M=00, Q=11, H=10）
    var ECC_LEVEL_M = 0;

    var MIN_VERSION = 1;
    var MAX_VERSION = 20;

    // 容量填充用的两个交替字节（ISO/IEC 18004 规定的 pad codewords）
    var PAD_CODEWORDS = [0xEC, 0x11];

    /* --------------------------- 标准查找表 --------------------------- */

    /*
     * 纠错等级 M 的分块表（ISO/IEC 18004 Table 9）。
     * 每行对应一个版本，字段依次为：
     *   [第 1 组块数, 第 1 组每块数据码字数, 第 2 组块数, 第 2 组每块数据码字数, 每块纠错码字数]
     * 下标 0 占位，便于用版本号直接索引。
     */
    var ECC_TABLE_M = [
        null,
        [1, 16, 0, 0, 10],     // v1
        [1, 28, 0, 0, 16],     // v2
        [1, 44, 0, 0, 26],     // v3
        [2, 32, 0, 0, 18],     // v4
        [2, 43, 0, 0, 24],     // v5
        [4, 27, 0, 0, 16],     // v6
        [4, 31, 0, 0, 18],     // v7
        [2, 38, 2, 39, 22],    // v8
        [3, 36, 2, 37, 22],    // v9
        [4, 43, 1, 44, 26],    // v10
        [1, 50, 4, 51, 30],    // v11
        [6, 36, 2, 37, 22],    // v12
        [8, 37, 1, 38, 22],    // v13
        [4, 40, 5, 41, 24],    // v14
        [5, 41, 5, 42, 24],    // v15
        [7, 45, 3, 46, 28],    // v16
        [10, 46, 1, 47, 28],   // v17
        [9, 43, 4, 44, 26],    // v18
        [3, 44, 11, 45, 26],   // v19
        [3, 41, 13, 42, 26]    // v20
    ];

    /*
     * 对齐图形中心坐标表（ISO/IEC 18004 Annex E）。
     * 每个版本给出一组横纵坐标，两两组合即为对齐图形中心，共 3 个角与定位图形重叠的组合需跳过。
     */
    var ALIGNMENT_CENTERS = [
        [],                        // v0 占位
        [],                        // v1
        [6, 18],                   // v2
        [6, 22],                   // v3
        [6, 26],                   // v4
        [6, 30],                   // v5
        [6, 34],                   // v6
        [6, 22, 38],               // v7
        [6, 24, 42],               // v8
        [6, 26, 46],               // v9
        [6, 28, 50],               // v10
        [6, 30, 54],               // v11
        [6, 32, 58],               // v12
        [6, 34, 62],               // v13
        [6, 26, 46, 66],           // v14
        [6, 26, 48, 70],           // v15
        [6, 26, 50, 74],           // v16
        [6, 30, 54, 78],           // v17
        [6, 30, 56, 82],           // v18
        [6, 30, 58, 86],           // v19
        [6, 34, 62, 90]            // v20
    ];

    /* --------------------------- GF(256) 与 Reed-Solomon --------------------------- */

    /*
     * GF(256) 运算表：本原多项式 x^8 + x^4 + x^3 + x^2 + 1（0x11D），生成元 α = 2。
     * GF_EXP 扩到 512 长度，使 log 相加后按下标直接取值，无需再对 255 取模。
     */
    var GF_EXP = new Array(512);
    var GF_LOG = new Array(256);

    (function initGaloisField() {
        var x = 1;
        var i;
        for (i = 0; i < 255; i++) {
            GF_EXP[i] = x;
            GF_LOG[x] = i;
            x <<= 1;
            if (x & 0x100) x ^= 0x11D;
        }
        for (i = 255; i < 512; i++) {
            GF_EXP[i] = GF_EXP[i - 255];
        }
        GF_LOG[0] = -1; // 0 的对数未定义，调用方在乘法里先判 0
    })();

    /**
     * GF(256) 乘法。
     * @param {number} a 0..255
     * @param {number} b 0..255
     * @returns {number} 0..255
     */
    function gfMul(a, b) {
        if (a === 0 || b === 0) return 0;
        return GF_EXP[GF_LOG[a] + GF_LOG[b]];
    }

    /**
     * 多项式乘法（系数按最高次项在前排列）。
     * @param {number[]} a 多项式 A
     * @param {number[]} b 多项式 B
     * @returns {number[]} 乘积多项式
     */
    function polyMul(a, b) {
        var out = new Array(a.length + b.length - 1);
        var i;
        var j;
        for (i = 0; i < out.length; i++) out[i] = 0;
        for (i = 0; i < a.length; i++) {
            for (j = 0; j < b.length; j++) {
                out[i + j] ^= gfMul(a[i], b[j]);
            }
        }
        return out;
    }

    /**
     * 生成 Reed-Solomon 生成多项式（首一，最高次项系数为 1）。
     * G(x) = (x - α^0)(x - α^1)...(x - α^(degree-1))，减法在 GF(2) 上等同加法。
     * @param {number} degree 纠错码字数（生成多项式次数）
     * @returns {number[]} 长度 degree+1 的系数数组，gen[0] === 1
     */
    function rsGeneratorPoly(degree) {
        var poly = [1];
        for (var i = 0; i < degree; i++) {
            poly = polyMul(poly, [1, GF_EXP[i]]);
        }
        return poly;
    }

    /**
     * 计算一段数据码字的 RS 纠错码字（余数多项式系数）。
     * @param {number[]} data 数据码字
     * @param {number[]} gen 生成多项式（长度 ecLength+1，gen[0] === 1）
     * @returns {number[]} 长度为 gen.length - 1 的纠错码字
     */
    function rsRemainder(data, gen) {
        var ecLen = gen.length - 1;
        var res = new Array(ecLen);
        var i;
        var j;
        for (i = 0; i < ecLen; i++) res[i] = 0;

        for (i = 0; i < data.length; i++) {
            var factor = data[i] ^ res[0];
            // 余数寄存器左移一位
            for (j = 0; j < ecLen - 1; j++) res[j] = res[j + 1];
            res[ecLen - 1] = 0;
            // 用生成多项式消去最高项
            if (factor !== 0) {
                for (j = 0; j < ecLen; j++) {
                    res[j] ^= gfMul(gen[j + 1], factor);
                }
            }
        }
        return res;
    }

    /* --------------------------- 文本与位流处理 --------------------------- */

    /**
     * 文本转 UTF-8 字节数组（优先 TextEncoder，缺失时手工编码）。
     * @param {string} text 文本
     * @returns {number[]} 字节数组（0..255）
     */
    function utf8Bytes(text) {
        var out = [];
        var i;
        if (typeof TextEncoder !== "undefined") {
            var encoded = new TextEncoder().encode(text);
            for (i = 0; i < encoded.length; i++) out.push(encoded[i]);
            return out;
        }
        for (i = 0; i < text.length; i++) {
            var code = text.charCodeAt(i);
            if (code < 0x80) {
                out.push(code);
            } else if (code < 0x800) {
                out.push(0xC0 | (code >> 6));
                out.push(0x80 | (code & 0x3F));
            } else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
                // 代理对合成码点
                var low = text.charCodeAt(i + 1);
                if (low >= 0xDC00 && low <= 0xDFFF) {
                    i++;
                    var cp = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00);
                    out.push(0xF0 | (cp >> 18));
                    out.push(0x80 | ((cp >> 12) & 0x3F));
                    out.push(0x80 | ((cp >> 6) & 0x3F));
                    out.push(0x80 | (cp & 0x3F));
                } else {
                    out.push(0xEF, 0xBF, 0xBD);
                }
            } else {
                out.push(0xE0 | (code >> 12));
                out.push(0x80 | ((code >> 6) & 0x3F));
                out.push(0x80 | (code & 0x3F));
            }
        }
        return out;
    }

    /**
     * 按版本查该版本总数据码字数（等级 M）。
     * @param {number} version 版本号 1..20
     * @returns {number}
     */
    function totalDataCodewords(version) {
        var info = ECC_TABLE_M[version];
        return info[0] * info[1] + info[2] * info[3];
    }

    /**
     * 按版本查该版本单块纠错码字数（等级 M）。
     * @param {number} version 版本号 1..20
     * @returns {number}
     */
    function eccPerBlock(version) {
        return ECC_TABLE_M[version][4];
    }

    /**
     * 选最小可用版本；超出 v20 容量返回 0。
     * @param {number} byteLength UTF-8 字节数
     * @returns {number} 版本号或 0
     */
    function pickVersion(byteLength) {
        for (var v = MIN_VERSION; v <= MAX_VERSION; v++) {
            // 模式指示符 4 位 + 字符计数（v1–9 为 8 位，v10+ 为 16 位）+ 数据位
            var countBits = v <= 9 ? 8 : 16;
            var requiredBits = 4 + countBits + byteLength * 8;
            var capacityBits = totalDataCodewords(v) * 8;
            if (requiredBits <= capacityBits) return v;
        }
        return 0;
    }

    /**
     * 把 value 的低 bits 位按高位在前追加到位数组。
     * @param {number[]} bits 位数组（元素为 0/1）
     * @param {number} value 数值
     * @param {number} bitCount 位宽
     */
    function appendBits(bits, value, bitCount) {
        for (var i = bitCount - 1; i >= 0; i--) {
            bits.push((value >>> i) & 1);
        }
    }

    /**
     * 生成数据码字序列（含模式、计数、数据、终止符、字节对齐与交替填充）。
     * @param {number[]} bytes UTF-8 字节数组
     * @param {number} version 版本号
     * @returns {number[]} 长度等于该版本数据码字总数的码字数组
     */
    function buildDataCodewords(bytes, version) {
        var dataCount = totalDataCodewords(version);
        var capacityBits = dataCount * 8;
        var bits = [];
        var i;

        // 模式指示符：Byte 模式 = 0100
        appendBits(bits, 0x4, 4);
        // 字符计数
        appendBits(bits, bytes.length, version <= 9 ? 8 : 16);
        // 数据字节
        for (i = 0; i < bytes.length; i++) {
            appendBits(bits, bytes[i], 8);
        }
        // 终止符：最多 4 个 0，容量不足时截短
        for (i = 0; i < 4 && bits.length < capacityBits; i++) {
            bits.push(0);
        }
        // 补 0 到字节边界
        while (bits.length % 8 !== 0) bits.push(0);

        var words = [];
        for (i = 0; i < bits.length; i += 8) {
            var word = 0;
            for (var b = 0; b < 8; b++) {
                word = (word << 1) | bits[i + b];
            }
            words.push(word);
        }
        // 交替填充 0xEC / 0x11 直到占满数据码字区
        var padIndex = 0;
        while (words.length < dataCount) {
            words.push(PAD_CODEWORDS[padIndex % 2]);
            padIndex++;
        }
        return words;
    }

    /**
     * 分块并计算每块纠错码字。
     * @param {number[]} dataWords 数据码字
     * @param {number} version 版本号
     * @returns {{data: number[], ec: number[]}[]} 分块结果
     */
    function splitIntoBlocks(dataWords, version) {
        var info = ECC_TABLE_M[version];
        var group1Count = info[0];
        var group1Size = info[1];
        var group2Count = info[2];
        var group2Size = info[3];
        var blocks = [];
        var offset = 0;
        var i;

        for (i = 0; i < group1Count; i++) {
            blocks.push({ data: dataWords.slice(offset, offset + group1Size), ec: [] });
            offset += group1Size;
        }
        for (i = 0; i < group2Count; i++) {
            blocks.push({ data: dataWords.slice(offset, offset + group2Size), ec: [] });
            offset += group2Size;
        }

        var gen = rsGeneratorPoly(eccPerBlock(version));
        for (i = 0; i < blocks.length; i++) {
            blocks[i].ec = rsRemainder(blocks[i].data, gen);
        }
        return blocks;
    }

    /**
     * 按标准规则交错排列各块的数据码字与纠错码字。
     * @param {{data: number[], ec: number[]}[]} blocks 分块结果
     * @returns {number[]} 最终码字序列
     */
    function interleave(blocks) {
        var maxData = 0;
        var maxEc = 0;
        var i;
        var j;
        for (i = 0; i < blocks.length; i++) {
            if (blocks[i].data.length > maxData) maxData = blocks[i].data.length;
            if (blocks[i].ec.length > maxEc) maxEc = blocks[i].ec.length;
        }

        var out = [];
        for (i = 0; i < maxData; i++) {
            for (j = 0; j < blocks.length; j++) {
                if (i < blocks[j].data.length) out.push(blocks[j].data[i]);
            }
        }
        for (i = 0; i < maxEc; i++) {
            for (j = 0; j < blocks.length; j++) {
                if (i < blocks[j].ec.length) out.push(blocks[j].ec[i]);
            }
        }
        return out;
    }

    /* --------------------------- 矩阵与功能图形 --------------------------- */

    /**
     * 创建 size × size 的空白矩阵（0 为浅色，1 为暗色）。
     * @param {number} size 边长（模块数）
     * @returns {number[][]}
     */
    function createMatrix(size) {
        var m = new Array(size);
        for (var y = 0; y < size; y++) {
            m[y] = new Array(size);
            for (var x = 0; x < size; x++) m[y][x] = 0;
        }
        return m;
    }

    /**
     * 画单个 7×7 定位图形及其 1 模块宽分隔符（越界部分忽略）。
     * @param {number[][]} modules 模块矩阵
     * @param {boolean[][]} isFunc 功能图形标记矩阵
     * @param {number} left 定位图形左上角 x
     * @param {number} top 定位图形左上角 y
     */
    function drawFinder(modules, isFunc, left, top) {
        var size = modules.length;
        for (var dy = -1; dy <= 7; dy++) {
            for (var dx = -1; dx <= 7; dx++) {
                var x = left + dx;
                var y = top + dy;
                if (x < 0 || y < 0 || x >= size || y >= size) continue;
                var dark = 0;
                // 7×7 范围：外圈 1 模块与中心 3×3 为暗，其余为浅；分隔符保持浅色
                if (dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6) {
                    var ring = dx === 0 || dx === 6 || dy === 0 || dy === 6;
                    var core = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
                    dark = ring || core ? 1 : 0;
                }
                modules[y][x] = dark;
                isFunc[y][x] = true;
            }
        }
    }

    /**
     * 画 5×5 对齐图形（中心在 cx, cy）。
     * @param {number[][]} modules 模块矩阵
     * @param {boolean[][]} isFunc 功能图形标记矩阵
     * @param {number} cx 中心 x
     * @param {number} cy 中心 y
     */
    function drawAlignment(modules, isFunc, cx, cy) {
        for (var dy = -2; dy <= 2; dy++) {
            for (var dx = -2; dx <= 2; dx++) {
                var x = cx + dx;
                var y = cy + dy;
                var dist = Math.max(Math.abs(dx), Math.abs(dy));
                // 距离 1 的一圈为浅色，其余（外框与中心点）为暗色
                modules[y][x] = dist === 1 ? 0 : 1;
                isFunc[y][x] = true;
            }
        }
    }

    /**
     * 计算格式信息 15 位编码：BCH(15,5) + 掩码 0x5412。
     * @param {number} eccBits 纠错等级位（M = 0）
     * @param {number} mask 掩码编号 0..7
     * @returns {number} 15 位格式信息
     */
    function formatBits(eccBits, mask) {
        var data = (eccBits << 3) | mask;
        var rem = data;
        for (var i = 0; i < 10; i++) {
            rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
        }
        return ((data << 10) | rem) ^ 0x5412;
    }

    /**
     * 预留格式信息区与固定暗模块（标记为功能图形，数据放置时跳过）。
     * @param {boolean[][]} isFunc 功能图形标记矩阵
     * @param {number} size 边长
     */
    function reserveFormatAreas(isFunc, size) {
        var i;
        // 第一份：列 8 的 0..5、行 7 的列 8、右下 (8,8)、行 8 的列 0..5
        for (i = 0; i <= 5; i++) isFunc[i][8] = true;
        isFunc[7][8] = true;
        isFunc[8][8] = true;
        isFunc[8][7] = true;
        for (i = 9; i < 15; i++) isFunc[8][14 - i] = true;
        // 第二份：行 8 右侧 8 个，列 8 下方 7 个
        for (i = 0; i < 8; i++) isFunc[8][size - 1 - i] = true;
        for (i = 8; i < 15; i++) isFunc[size - 15 + i][8] = true;
        // 固定暗模块 (x=8, y=size-8)
        isFunc[size - 8][8] = true;
    }

    /**
     * 写入格式信息（两份冗余副本）与固定暗模块。
     * @param {number[][]} modules 候选矩阵
     * @param {number} size 边长
     * @param {number} eccBits 纠错等级位
     * @param {number} mask 掩码编号
     */
    function writeFormatBits(modules, size, eccBits, mask) {
        var bits = formatBits(eccBits, mask);
        var i;

        function bit(index) {
            return (bits >>> index) & 1;
        }

        // 第一份：围绕左上定位图形
        for (i = 0; i <= 5; i++) modules[i][8] = bit(i);
        modules[7][8] = bit(6);
        modules[8][8] = bit(7);
        modules[8][7] = bit(8);
        for (i = 9; i < 15; i++) modules[8][14 - i] = bit(i);

        // 第二份：左下与右上
        for (i = 0; i < 8; i++) modules[8][size - 1 - i] = bit(i);
        for (i = 8; i < 15; i++) modules[size - 15 + i][8] = bit(i);

        // 固定暗模块
        modules[size - 8][8] = 1;
    }

    /**
     * 计算版本信息 18 位编码：BCH(18,6)，生成多项式 0x1F25。
     * @param {number} version 版本号（>= 7）
     * @returns {number} 18 位版本信息
     */
    function versionBits(version) {
        var rem = version;
        for (var i = 0; i < 12; i++) {
            rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
        }
        return (version << 12) | (rem & 0xFFF);
    }

    /**
     * 写入版本信息（v7 起才需要，右上与左下各一份）。
     * @param {number[][]} modules 模块矩阵
     * @param {boolean[][]} isFunc 功能图形标记矩阵
     * @param {number} size 边长
     * @param {number} version 版本号
     */
    function writeVersionInfo(modules, isFunc, size, version) {
        var bits = versionBits(version);
        for (var i = 0; i < 18; i++) {
            var bit = (bits >>> i) & 1;
            var a = size - 11 + (i % 3);
            var b = Math.floor(i / 3);
            // (x=a, y=b) 位于右上区域；(x=b, y=a) 位于左下区域
            modules[b][a] = bit;
            isFunc[b][a] = true;
            modules[a][b] = bit;
            isFunc[a][b] = true;
        }
    }

    /**
     * 构建带全部功能图形（尚未放数据与格式信息）的基础矩阵。
     * @param {number} version 版本号
     * @returns {{size: number, modules: number[][], isFunc: boolean[][]}}
     */
    function buildBaseMatrix(version) {
        var size = version * 4 + 17;
        var modules = createMatrix(size);
        var isFunc = [];
        var x;
        var y;
        var i;
        var j;

        for (y = 0; y < size; y++) {
            isFunc[y] = new Array(size);
            for (x = 0; x < size; x++) isFunc[y][x] = false;
        }

        // 三个定位图形 + 分隔符
        drawFinder(modules, isFunc, 0, 0);
        drawFinder(modules, isFunc, size - 7, 0);
        drawFinder(modules, isFunc, 0, size - 7);

        // 时序图形：第 6 行与第 6 列，从坐标 8 开始到 size-9 交替明暗
        for (i = 8; i < size - 8; i++) {
            var timingBit = (i % 2 === 0) ? 1 : 0;
            modules[6][i] = timingBit;
            isFunc[6][i] = true;
            modules[i][6] = timingBit;
            isFunc[i][6] = true;
        }

        // 对齐图形：两两组合中心坐标，跳过与定位图形重叠的三个角
        var centers = ALIGNMENT_CENTERS[version];
        var first = centers[0];
        var last = centers[centers.length - 1];
        for (i = 0; i < centers.length; i++) {
            for (j = 0; j < centers.length; j++) {
                var cx = centers[j];
                var cy = centers[i];
                if (cx === first && cy === first) continue;
                if (cx === last && cy === first) continue;
                if (cx === first && cy === last) continue;
                drawAlignment(modules, isFunc, cx, cy);
            }
        }

        // 预留格式信息区与固定暗模块
        reserveFormatAreas(isFunc, size);

        // 版本信息（v7 及以上）
        if (version >= 7) {
            writeVersionInfo(modules, isFunc, size, version);
        }

        return { size: size, modules: modules, isFunc: isFunc };
    }

    /* --------------------------- 数据放置与掩码 --------------------------- */

    /**
     * 复制二维矩阵。
     * @param {number[][]} matrix 源矩阵
     * @returns {number[][]} 深拷贝
     */
    function copyMatrix(matrix) {
        var out = new Array(matrix.length);
        for (var y = 0; y < matrix.length; y++) {
            out[y] = matrix[y].slice();
        }
        return out;
    }

    /**
     * 按之字形（两列一组，跳过第 6 列）把码字位放入非功能模块，剩余位留 0。
     * @param {number[][]} baseModules 基础矩阵（会被复制，不修改入参）
     * @param {boolean[][]} isFunc 功能图形标记矩阵
     * @param {number[]} codewords 交错后的码字序列
     * @returns {number[][]} 已填入数据的矩阵
     */
    function placeData(baseModules, isFunc, codewords) {
        var size = baseModules.length;
        var modules = copyMatrix(baseModules);
        var totalBits = codewords.length * 8;
        var bitIndex = 0;

        for (var right = size - 1; right >= 1; right -= 2) {
            // 第 6 列是竖直时序图形，跳过整列
            if (right === 6) right = 5;
            // 相邻列对交替从下往上 / 从上往下填充
            var upward = ((right + 1) & 2) === 0;
            for (var vert = 0; vert < size; vert++) {
                for (var j = 0; j < 2; j++) {
                    var x = right - j;
                    var y = upward ? size - 1 - vert : vert;
                    if (isFunc[y][x]) continue;
                    var dark = 0;
                    if (bitIndex < totalBits) {
                        dark = (codewords[bitIndex >> 3] >>> (7 - (bitIndex & 7))) & 1;
                        bitIndex++;
                    }
                    modules[y][x] = dark;
                }
            }
        }
        return modules;
    }

    /**
     * 判断某模块在该掩码下是否翻转（ISO/IEC 18004 8 种掩码）。
     * @param {number} mask 掩码编号 0..7
     * @param {number} x 列
     * @param {number} y 行
     * @returns {boolean}
     */
    function maskCondition(mask, x, y) {
        switch (mask) {
        case 0:
            return (x + y) % 2 === 0;
        case 1:
            return y % 2 === 0;
        case 2:
            return x % 3 === 0;
        case 3:
            return (x + y) % 3 === 0;
        case 4:
            return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
        case 5:
            return ((x * y) % 2) + ((x * y) % 3) === 0;
        case 6:
            return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
        case 7:
            return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
        default:
            return false;
        }
    }

    /**
     * 对非功能模块施加掩码并写入对应格式信息。
     * @param {number[][]} dataModules 已填数据的矩阵
     * @param {boolean[][]} isFunc 功能图形标记矩阵
     * @param {number} mask 掩码编号
     * @param {number} eccBits 纠错等级位
     * @returns {number[][]} 掩码后的矩阵
     */
    function applyMask(dataModules, isFunc, mask, eccBits) {
        var size = dataModules.length;
        var out = copyMatrix(dataModules);
        for (var y = 0; y < size; y++) {
            for (var x = 0; x < size; x++) {
                if (!isFunc[y][x] && maskCondition(mask, x, y)) {
                    out[y][x] = out[y][x] ? 0 : 1;
                }
            }
        }
        writeFormatBits(out, size, eccBits, mask);
        return out;
    }

    /* --------------------------- 掩码评分 --------------------------- */

    /**
     * 规则 3 检查：一行/一列是否出现 1:1:3:1:1 图形且一侧紧邻 4 个浅色模块。
     * @param {number[][]} modules 矩阵
     * @param {number} size 边长
     * @returns {number} 命中次数
     */
    function countFinderLike(modules, size) {
        var hits = 0;
        var i;
        for (var isRow = 0; isRow <= 1; isRow++) {
            for (var line = 0; line < size; line++) {
                // 抽出当前行/列的位序列，统一按一维处理
                var seq = new Array(size);
                for (i = 0; i < size; i++) {
                    seq[i] = isRow ? modules[line][i] : modules[i][line];
                }
                for (i = 0; i + 6 < size; i++) {
                    var matchPattern =
                        seq[i] === 1 && seq[i + 1] === 0 && seq[i + 2] === 1 &&
                        seq[i + 3] === 1 && seq[i + 4] === 1 && seq[i + 5] === 0 &&
                        seq[i + 6] === 1;
                    if (!matchPattern) continue;
                    var beforeLight = i >= 4 &&
                        seq[i - 1] === 0 && seq[i - 2] === 0 &&
                        seq[i - 3] === 0 && seq[i - 4] === 0;
                    var afterLight = i + 10 < size &&
                        seq[i + 7] === 0 && seq[i + 8] === 0 &&
                        seq[i + 9] === 0 && seq[i + 10] === 0;
                    if (beforeLight || afterLight) hits++;
                }
            }
        }
        return hits;
    }

    /**
     * 按标准 4 条惩罚规则为矩阵打分，分数越低越好。
     * @param {number[][]} modules 矩阵
     * @returns {number} 总惩罚分
     */
    function penaltyScore(modules) {
        var size = modules.length;
        var score = 0;
        var x;
        var y;
        var runLen;
        var runColor;

        // 规则 1：行/列连续同色模块 >= 5，每段罚 3 + (长度 - 5)
        for (y = 0; y < size; y++) {
            runColor = modules[y][0];
            runLen = 1;
            for (x = 1; x < size; x++) {
                if (modules[y][x] === runColor) {
                    runLen++;
                } else {
                    if (runLen >= 5) score += 3 + (runLen - 5);
                    runColor = modules[y][x];
                    runLen = 1;
                }
            }
            if (runLen >= 5) score += 3 + (runLen - 5);
        }
        for (x = 0; x < size; x++) {
            runColor = modules[0][x];
            runLen = 1;
            for (y = 1; y < size; y++) {
                if (modules[y][x] === runColor) {
                    runLen++;
                } else {
                    if (runLen >= 5) score += 3 + (runLen - 5);
                    runColor = modules[y][x];
                    runLen = 1;
                }
            }
            if (runLen >= 5) score += 3 + (runLen - 5);
        }

        // 规则 2：2×2 同色块，每块罚 3
        for (y = 0; y < size - 1; y++) {
            for (x = 0; x < size - 1; x++) {
                var c = modules[y][x];
                if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
                    score += 3;
                }
            }
        }

        // 规则 3：1:1:3:1:1 类似定位图形，每处罚 40
        score += countFinderLike(modules, size) * 40;

        // 规则 4：暗模块占比偏离 50% 的程度，每 5% 罚 10
        var dark = 0;
        for (y = 0; y < size; y++) {
            for (x = 0; x < size; x++) {
                if (modules[y][x]) dark++;
            }
        }
        var total = size * size;
        var deviation = Math.floor(Math.abs(dark * 100 - total * 50) / (total * 5)) * 10;
        score += deviation;

        return score;
    }

    /* --------------------------- 对外接口 --------------------------- */

    /**
     * 把文本编码为 QR Code 矩阵（Byte 模式、纠错等级 M）。
     * @param {string} text 待编码文本
     * @param {object} [options] 预留选项（当前仅支持纠错等级 M，不做其它切换）
     * @returns {{version: number, size: number, modules: boolean[][]}}
     * @throws {Error} 文本非法、为空或超出 v20 容量时抛出中文错误
     */
    function encode(text, options) {
        if (typeof text !== "string") {
            throw new Error("二维码内容必须是文本，无法生成二维码");
        }
        if (!text.length) {
            throw new Error("订阅链接为空，无法生成二维码");
        }

        var bytes = utf8Bytes(text);
        var version = pickVersion(bytes.length);
        if (!version) {
            throw new Error("订阅链接过长，无法生成二维码");
        }

        var dataWords = buildDataCodewords(bytes, version);
        var blocks = splitIntoBlocks(dataWords, version);
        var codewords = interleave(blocks);

        var base = buildBaseMatrix(version);
        var dataModules = placeData(base.modules, base.isFunc, codewords);

        // 依次尝试 8 种掩码，取惩罚分最低的一种
        var best = null;
        var bestScore = Infinity;
        for (var mask = 0; mask < 8; mask++) {
            var candidate = applyMask(dataModules, base.isFunc, mask, ECC_LEVEL_M);
            var score = penaltyScore(candidate);
            if (score < bestScore) {
                bestScore = score;
                best = candidate;
            }
        }

        // 转为布尔矩阵输出：true 表示暗模块
        var out = new Array(base.size);
        for (var y = 0; y < base.size; y++) {
            out[y] = new Array(base.size);
            for (var x = 0; x < base.size; x++) {
                out[y][x] = best[y][x] === 1;
            }
        }

        return { version: version, size: base.size, modules: out };
    }

    /**
     * 转义 XML 属性值中的特殊字符，避免调用方传入的配色破坏 SVG 结构。
     * @param {string} value 原始值
     * @returns {string}
     */
    function escapeAttr(value) {
        return String(value)
            .replace(/&/g, "&amp;")
            .replace(/"/g, "&quot;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
    }

    /**
     * 生成可直接嵌入页面的 SVG 二维码。
     * 注意：aria-label 固定为「订阅链接二维码」，输入文本不会出现在任何 SVG 属性/文本里。
     * @param {string} text 待编码文本
     * @param {{margin?: number, scale?: number, dark?: string, light?: string}} [options] 外观选项
     * @returns {string} SVG 字符串
     */
    function toSvg(text, options) {
        var opts = options || {};
        var margin = 4;
        if (typeof opts.margin === "number" && isFinite(opts.margin) && opts.margin >= 0) {
            margin = Math.floor(opts.margin);
        }
        var scale = 4;
        if (typeof opts.scale === "number" && isFinite(opts.scale) && opts.scale > 0) {
            scale = opts.scale;
        }
        var dark = typeof opts.dark === "string" && opts.dark ? opts.dark : "#0f172a";
        var light = typeof opts.light === "string" && opts.light ? opts.light : "#ffffff";

        var qr = encode(text, options);
        var size = qr.size;
        var total = size + margin * 2;
        var pixelSize = Math.round(total * scale);

        // 每行合并连续暗模块为一个矩形子路径，减少 SVG 体积
        var segments = [];
        var y;
        var x;
        for (y = 0; y < size; y++) {
            x = 0;
            while (x < size) {
                if (!qr.modules[y][x]) {
                    x++;
                    continue;
                }
                var start = x;
                while (x < size && qr.modules[y][x]) x++;
                var runLen = x - start;
                segments.push(
                    "M" + (start + margin) + " " + (y + margin) +
                    "h" + runLen + "v1h-" + runLen + "z"
                );
            }
        }

        var parts = [];
        parts.push(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + " " + total +
            '" width="' + pixelSize + '" height="' + pixelSize +
            '" shape-rendering="crispEdges" role="img" aria-label="订阅链接二维码">'
        );
        parts.push(
            '<rect x="0" y="0" width="' + total + '" height="' + total +
            '" fill="' + escapeAttr(light) + '"/>'
        );
        parts.push('<path fill="' + escapeAttr(dark) + '" d="' + segments.join("") + '"/>');
        parts.push("</svg>");
        return parts.join("");
    }

    var api = {
        encode: encode,
        toSvg: toSvg,
        maxVersion: MAX_VERSION,
        eccLevel: "M"
    };

    root.WarpQR = api;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
})(typeof window !== "undefined" ? window : globalThis);
