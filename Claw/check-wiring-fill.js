// Claw/check-wiring-fill.js —— v1.8.153 布线/光缆多品类占位回填 + 固化默认首选款守门
// 防回归：光缆/配线架/理线架/跳线/终端盒·ODF/耦合器/光模块/机柜 被写成「品类（型号待确认）」拿不到价；
//         以及固化首选款被误改、首选缺失时不能回落到同规格其他型号。
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const IDX = fs.readFileSync(path.join(ROOT, 'cloudfunctions/aiChat/index.js'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name); } }

function sliceFn(src, start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error('找不到片段：' + start);
  return src.slice(a, b);
}
const normSrc = sliceFn(IDX, 'function normModel', 'function jsonBody');
const fillSrc = sliceFn(IDX, 'function placeholderNeedOf', '// v1.8.151：客户可见');
const api = new Function(normSrc + '\n' + fillSrc + '\nreturn { placeholderNeedOf, resolveNeedProduct, fillPlaceholderItems, preferredModelOf, PREFERRED_MODELS };')();
const { placeholderNeedOf, resolveNeedProduct, fillPlaceholderItems, preferredModelOf, PREFERRED_MODELS } = api;

// 云端真实商品样本（摘要/类目/价格来自 2027-01-02 云库实查，原样截取关键规格词）
const P = (model, categoryName, summary, retailPrice) => ({ model, categoryName, brand: '胜为', summary, retailPrice, wholesalePrice: retailPrice, unit: '台' });
const CATALOG = [
  // 面板
  P('CSIP301H', '模块面板配线架', '胜为单口网络面板，通用86型 单口 网络/电话 空板 ABS 白色', 5.5),
  P('CSIP302H', '模块面板配线架', '胜为双口网络面板，通用86型 双口 网络/电话 空板 ABS 白色', 5.5),
  P('CSIP304H', '模块面板配线架', '胜为四口网络面板，通用86型 四口 网络/电话 空板 ABS 白色', 7.2),
  P('CSIP301E', '模块面板配线架', '胜为工程级单口语音信息面板 CSIP301E，通用86型 单口 网络/电话 空板 ABS 金色', 9),
  P('CMBSC01H', '模块面板配线架', '胜为单口SC单模光纤面板 含模块，通用86型 单口 SC单模 ABS 白色 含模块', 8.9),
  P('CMBLC01H', '模块面板配线架', '胜为单口LC单模双工光纤面板 含模块，通用86型 单口 LC单模双工单模 ABS 白色 含模块', 13),
  P('CMBHD01H', '模块面板配线架', '胜为HDMI直通面板，单口HDMI面板，白色，按压式自动卡扣 含直通母对母模块*1', 29),
  // 模块
  P('CMK6003H', '模块面板配线架', '胜为免打网络模块六类千兆，RJ45型8P8C六类千兆免打模块非屏蔽PC 白色90度3U', 7.9),
  P('CMK6004H', '模块面板配线架', '胜为网络模块 六类千兆，RJ45型 8P8C 六类 千兆 180度打线模块 非屏蔽 PC 白色', 10.5),
  P('SIM-601', '模块面板配线架', '胜为网络信息模块，RJ45型 8P8C 六类 千兆 打线模块 PC 白色', 10),
  P('CMK5003H', '模块面板配线架', '胜为免打网络模块超五类百兆，RJ45型8P8C超五类百兆免打模块非屏蔽PC白色90度3U', 6.5),
  P('SIM-501', '模块面板配线架', '胜为网络信息模块，RJ45型 8P8C 超五类 百兆 打线模块 PC 白色', 8),
  P('WNDF6001', '模块面板配线架', '胜为六类免打网络模块，RJ45型 8P8C 六类 千兆 免打模块 屏蔽 锌合金 银色', 20),
  P('WNDF5001', '模块面板配线架', '胜为超五类免打网络模块，RJ45型 8P8C 超五类 百兆 免打模块 屏蔽 锌合金 银色', 15),
  P('CMK6A001', '模块面板配线架', '胜为超六类非屏蔽180度3μ打线模块CMK6A001，RJ45型 8P8C 超六类 万兆 3μ 180度打线模块 非屏蔽', 8.5),
  P('CMK6A002', '模块面板配线架', '胜为超六类非屏蔽50μ免打模块CMK6A002，RJ45型 8P8C 超六类 万兆 50μ 免打模块 非屏蔽', 10),
  P('CMK6A01X', '模块面板配线架', '胜为超六类免打网络模块，RJ45型 8P8C 超六类 万兆 免打模块 屏蔽 锌合金 银色', 21),
  P('CMK6102G', '模块面板配线架', '胜为六类直通网络模块，RJ45型 8P8C 六类 千兆 直通模块 非屏蔽 PC外壳 黑色', 9.9),
  P('CMK5102G', '模块面板配线架', '胜为超五类直通网络模块，RJ45型 8P8C 超五类 百兆 直通模块 非屏蔽 PC外壳 黑色', 8.8),
  P('SIM-301', '模块面板配线架', '胜为电话语音模块，RJ11型 6P4C 电话打线模块 白色', 4.5),
  P('CMK3003H', '模块面板配线架', '胜为免打电话模块，RJ11型 6P4C免打电话模块非屏蔽PC白色90度3U', 6),
  // 水晶头
  P('CRJ6050U', '水晶头', '胜为六类网络水晶头3μ，RJ45型 8P8C 六类 千兆 非屏蔽 三叉镀金3U 透明PC料 50个/袋', 17.9),
  P('RC-5100', '水晶头', '胜为六类网络水晶头15μ 100个，RJ45型 8P8C 六类 千兆 非屏蔽 三叉镀金15U 100个/盒', 47),
  P('CRC6050F', '水晶头', '胜为六类屏蔽水晶头3μ，RJ45型 8P8C 六类 千兆 铜镀镍屏蔽 三叉镀金3U 透明PC料 50个/袋', 29),
  P('CRJ5050U', '水晶头', '胜为超五类网络水晶头3μ，RJ45型 8P8C 超五类 百兆 非屏蔽 三叉镀金3U 透明PC料 50/袋', 10),
  P('CRF5050F', '水晶头', '胜为超五类屏蔽水晶头3μ，超五类网络屏蔽水晶头 3U加厚镀金 50个装 铁壳镀镍', 26),
  P('CRJ6A050U', '水晶头', '超六类非屏蔽两件式水晶头3μ，RJ45型 8P8C 超六类 千兆 非屏蔽两件式 三叉镀金3U 50个/袋', 53.9),
  P('C6P4C100', '水晶头', '胜为电话水晶头，6P4C 三叉镀金1μ 孔径：1.02±0.02mm 100个装', 15),
  // 网线
  P('CXC6305D', '网线', '胜为 UTP CAT6 室内非屏蔽六类网络工程线 UTP CAT6 23AWG 4P 0.53蓝色 305米/箱', 715),
  P('CXC5305S', '网线', '胜为 UTP CAT5E 室内非屏蔽超五类网络工程线 UTP CAT5 24AWG 4P 0.45 灰色 305米/箱', 509),
  P('CLC6A57', '网线', '胜为 UTP CAT6A 超六类非屏蔽 CAT6A UTP 0.57BC PVC 无氧铜0.57线芯 深蓝色 305米/轴', 930),
  P('CLC6A57F', '网线', '胜为 FTP CAT6A 超六类双重屏蔽 6A FTP 无氧铜0.57线芯 PVC外被 深蓝色 305米/轴', 1281),
  P('CX6305FP', '网线', '胜为 FTP CAT6 六类单屏蔽 FTP CAT6 23AWG 4P 六类单屏蔽0.55 过福禄克测试305米/箱 灰色', 957),
  P('LCO-6305', '网线', '胜为 UTP CAT6 室外六类非屏蔽 UTP CAT6 23AWG 4P 无氧铜0.57线芯 PE+PVC双护套 黑色 305米/轴', 931),
  P('LCO-5305C', '网线', '胜为 UTP CAT5E 室外超五类非屏蔽UTP CAT5E 24AWG 4P 无氧铜0.5线芯 PE单护套 黑色 305米/轴', 702),
  P('CL5305FP', '网线', '胜为 FTP CAT5E 超五类单屏蔽 FTP CAT5E 24AWG 4P PVC外被 麦拉+地线+铝箔 0.51mm 305米/箱 灰色', 799),
  // 配线架 / 理线架（同一类目）
  P('CNDF624D', '模块面板配线架', '胜为六类镀金工程版24口网络配线架，1U机架式 24口镀金工程版 六类 千兆 冷轧板黑色 6位一体式模块', 120),
  P('NDF-648G', '模块面板配线架', '胜为六类镀金工程版48口高密网络配线架，1U机架式 48口镀金工程版 六类 千兆 冷轧板黑色 高密集成式模块', 320),
  P('NDF-548', '模块面板配线架', '胜为超五类48口网络配线架，2U机架式 48口 超五类 百兆 冷轧板黑色 6位一体式模块', 338),
  P('CNDF524W', '模块面板配线架', '胜为超五类24口网络配线架配理线环，1U机架式 24口 超五类 百兆 冷轧板黑色 6位一体式模块 配可调式理线环', 135),
  P('CNDF-6A24', '模块面板配线架', '网络配线架，1U机架式 24口 超六类 万兆非屏蔽配线架', 199),
  P('CNDF6A24', '模块面板配线架', '胜为超六类屏蔽24口配线架满配，1U机架式 24口 超六类 万兆 冷轧板黑色 锌合金免打屏蔽模块', 640),
  P('CNDF024G', '模块面板配线架', '胜为网络配线架空架，1U 24口 非屏蔽 配线架空架 前拆款 冷轧钢板 黑色', 78),
  P('CVDF250G', '模块面板配线架', '胜为语音配线架25口 RJ11，1U机架式 25口 RJ11 6P4C 模块式 冷轧板 黑色', 79),
  P('SWCDDF8', '模块面板配线架', '胜为DDF配线架16个三通头，75欧8系统 冷轧板贝吉色 19英寸翻转式 16个三通头', 615),
  P('CLXJ024', '模块面板配线架', '网络理线架，加厚型 19英寸1U 24口 冷轧板 黑色', 18.9),
  P('CLXJ048', '模块面板配线架', '网络理线架，加厚型 19英寸1U 48口 冷轧板 黑色', 18.9),
  P('CLXJ001', '模块面板配线架', '网络理线架，1U机架式 毛刷理线架', 24),
  // 光缆
  P('BGYTA-12C-2KM', '光缆', '胜为GYTA室外单模12芯层绞式铠装光缆2000米/轴 BGYTA-12C-2KM 2000米/轴', 4095),
  P('BGYTA-12-3KM', '光缆', '胜为GYTA室外单模12芯层绞式铠装光缆3000米/轴 BGYTA-12-3KM 3000米/轴', 6552),
  P('BGYTA-12C-3KM', '光缆', '胜为GYTA室外单模12芯层绞式铠装光缆3000米/轴 BGYTA-12C-3KM 3000米/轴', 6143),
  P('BGYTA-24C-2KM', '光缆', '胜为GYTA室外单模24芯层绞式铠装光缆2000米/轴 BGYTA-24C-2KM 2000米/轴', 5895),
  P('BGJX1050', '光缆', '胜为室内皮线光缆1芯2钢 纤芯 500米BGJX1050 500米/轴', 223),
  P('BGJY2050', '光缆', '胜为室外皮线光缆2芯3钢 纤芯 500米BGJY2050 500米/轴', 391),
  P('BGJX4050', '光缆', '胜为室内皮线光缆4芯2钢 纤芯 500米BGJX4050 500米/轴', 566),
  // 网络跳线
  P('LC-1201G', '六类网络跳线', '胜为六类千兆PVC网络连接线 黑色 1m，CAT6 UTP 26AWG CCA+十字架PVC OD:5.8mm', 3.9),
  P('LC-1202G', '六类网络跳线', '胜为六类千兆PVC网络连接线 黑色 2m，CAT6 UTP 26AWG CCA+十字架PVC OD:5.8mm', 3.5),
  P('LC-1203G', '六类网络跳线', '胜为六类千兆PVC网络连接线 黑色 3m，CAT6 UTP 26AWG CCA+十字架PVC OD:5.8mm', 5.1),
  P('LC-1201A', '六类网络跳线', '胜为六类网络跳线 CAT6千兆 红色 1米 LC-1201A，CAT6 UTP 26AWG CCA+十字架PVC', 5),
  P('LC-2010C', '超五类网络跳线', '胜为超五类非屏蔽网络跳线 无氧铜 清水蓝1m，RJ45公对公 CAT5e百兆 PVC清水蓝线材 26AWG 无氧铜', 5),
  P('LC-16010G', '超六、七、八类网络跳线', '胜为超六类非屏蔽网络跳线 黑色 1米 LC-16010G，CAT6A RJ45公对公 UTP 万兆 黑色线材 24AWG CCA', 4.4),
  P('WLC1001G', '超五类网络跳线', '胜为超五类百兆PVC网络连接线 铜包铝 黑色 1m，RJ45公对公 CAT5e百兆 PVC黑色线材', 3.7),
  // 光纤跳线
  P('FSC-101X', '单模光纤跳线', '胜为电信级SC-SC单模单芯3米 9/125，电信级光纤跳线 SC-SC UPC 单模单芯 9/125 A级纤芯', 7),
  P('FSC-101', '单模光纤跳线', '胜为电信级SC-SC单模单芯3米 9/125，电信级光纤跳线 SC-SC UPC 单模单芯 9/125 A级纤芯', 7),
  P('FSC-1011', '单模光纤跳线', '胜为电信级SC-SC单模单芯1米 9/125，电信级光纤跳线 SC-SC UPC 单模单芯 9/125 A级纤芯', 7),
  P('FSC-107A', '单模光纤跳线', '胜为电信级光纤跳线LC-LC单模单芯3米，电信级光纤跳线 LC-LC UPC 单模单芯 9/125 A级纤芯', 12),
  P('FSC-108A', '单模光纤跳线', '胜为电信级光纤跳线LC-SC单模单芯3米，电信级光纤跳线 LC-SC UPC 单模单芯 9/125 A级纤芯', 12),
  P('FOC-1030', '多模光纤跳线', '胜为电信级LC-LC多模双工卡扣3米OM3 50/125 湖水蓝，电信级光纤跳线 LC-LC UPC 多模双芯OM3', 30),
  P('FLCK-0101', '铠装光纤跳线', 'LC-LC 单模单芯铠装光纤跳线1m FLCK-0101，光纤类型：LC-LC 单模单芯 外被材质：LSZH 铠装材料：高性能不锈钢铠', 14),
  // 终端盒 / ODF / 尾纤 / 分纤箱
  P('FBM-104KF', 'ODF架终端盒预端接', '光纤终端盒4口空盒方口，4口壁挂式 黑色外壳 材质0.6mm冷轧钢板 SC/LC适配器', 17.9),
  P('FWBO-108KF', 'ODF架终端盒预端接', '胜为光纤终端盒8口空盒方口 FWBO-108KF，8口壁挂式 黑色外壳 SC/LC适配器', 28),
  P('FWBO-144S-S', 'ODF架终端盒预端接', '胜为光纤终端盒4口单模满配，光纤终端盒 4口4芯满配 壁挂式 单模 SC接口 小号12芯熔接盘*1', 29),
  P('ODF-1024', 'ODF架终端盒预端接', '【不含熔纤盘，需搭配ABS熔纤盘使用】胜为24芯ODF光纤配线架，24芯空架不带空盘 标准19英寸机架式 冷轧板', 220),
  P('FSS-1210', 'ODF架终端盒预端接', '12芯单模SC束状尾纤，12芯单模SC束状尾纤 插损≤0.2dB 回损≥50dB 1.2米 9/125', 38),
  P('FLS-1210', 'ODF架终端盒预端接', '12芯单模LC束状尾纤，12芯单模LC束状尾纤 插损≤0.2dB 回损≥50dB 1.2米 9/125', 38),
  P('BFQ00024', 'ODF机柜，光交箱，分纤箱', '光缆分纤箱24芯空箱 BFQ00024，分纤箱24芯空箱 镀锌板 尺寸：370x300x80mm 0.8mm厚度', 115),
  // 耦合器
  P('OCS-101', '耦合器冷接子', '胜为光纤耦合器法兰盘 SC-SC，光纤法兰盘 单工直通 SC-SC 带防尘盖 ABS 蓝色 1个/袋', 2.46),
  P('OCL-201', '耦合器冷接子', '胜为光纤耦合器法兰盘 LC-LC，光纤法兰盘 双工直通 LC-LC 带防尘盖 ABS 蓝色 1个/袋', 6.5),
  P('OCC-101', '耦合器冷接子', '胜为电信级蝶形光缆快速冷接子，皮线光纤快速连接器 蝶形光缆 PE料 黑色外壳 1个/袋', 9),
  P('BRXG0240', '耦合器冷接子', '光纤熔接保护套管60mm 内外径1.5/3.2mm 240PCS/包，光纤熔接保护套管 热缩型', 14.7),
  // 光模块
  P('BSFP-SM20', '光模块', '胜为10/100/1000兆自适应SFP光纤模块 单模双纤，十百千兆自适应，带D，SFP光模块千兆1.25G单模双纤光纤', 59),
  P('BGM0003G', '光模块', '胜为万兆光纤模块单模双纤，SFP+光纤模块 10G 单模双纤 波长1310nm 距离10KM LC接口 锌合金外壳', 133),
  P('BGM0004G', '光模块', '胜为万兆光纤模块多模双纤，SFP+光纤模块 10G 多模双纤 波长850nm 距离300米 LC接口 锌合金外壳', 149),
  P('BGR0125G', '光模块', '胜为电口模块 千兆 华为码，SFP电口模块 1.25G 传输距离100M RJ45接口 锌合金外壳 华为码', 71),
  // 机柜
  P('XC320606', '机柜', '胜为网络机柜XC320606，42U机柜 尺寸2050*600*600mm 平网孔门 冷轧板黑色 配胜为8位10A铝合金PDU', 1950),
  P('XC312606', '机柜', '胜为网络机柜XC312606，22U机柜 尺寸1160*600*600mm 平网孔门 冷轧板黑色 配胜为8位10A铝合金PDU', 1550),
  P('CJG1254J', '机柜', '胜为网络机柜CJG1254J，12U机柜 尺寸635*550*450mm 钢化玻璃门板 灰白色 可挂墙', 445),
  P('CJG1866J', '机柜', '胜为网络机柜CJG1866J，18U机柜 尺寸983*600*600mm 圆弧网孔门 冷轧板灰白色 配6位10A塑壳电源插座', 1150),
  P('CJG4260G', '机柜', '胜为服务器机柜CJG4260G，42U机柜 尺寸2050*600*1000mm 圆弧网孔门 冷轧板黑色 配6位10A塑壳电源插座', 2300)
];

const pick = (need, cat) => { const p = resolveNeedProduct(need, cat || CATALOG); return p ? p.model : null; };
function eq(need, expect, name) { const got = pick(need); ok(got === expect, name + '（' + need + ' → ' + got + '）'); }

console.log('— 首选表自洽 —');
ok(PREFERRED_MODELS.length >= 40 && PREFERRED_MODELS.every(x => x.kind && x.re instanceof RegExp && x.model), '固化首选表结构完整（kind + 正则 + 型号）');
const prefModels = PREFERRED_MODELS.map(x => x.model);
ok(new Set(prefModels).size === prefModels.length, '静态首选表无重复型号');

console.log('— 面板 / 模块 / 水晶头 —');
eq('单孔信息插座面板', 'CSIP301H', '单口面板首选 CSIP301H');
eq('双口信息面板', 'CSIP302H', '双口面板首选 CSIP302H');
eq('四口网络面板', 'CSIP304H', '四口面板首选 CSIP304H');
eq('单口SC单模光纤面板', 'CMBSC01H', '光纤面板不误选网络面板');
eq('单口LC光纤面板', 'CMBLC01H', 'LC 光纤面板首选 CMBLC01H');
eq('六类免打模块', 'CMK6003H', '六类免打模块首选 CMK6003H');
eq('六类打线模块', 'SIM-601', '六类打线模块首选 SIM-601');
eq('六类屏蔽免打模块', 'WNDF6001', '六类屏蔽模块 → 屏蔽款 WNDF6001');
eq('超六类免打模块', 'CMK6A002', '超六类免打模块首选 CMK6A002');
eq('超五类免打模块', 'CMK5003H', '超五类免打模块首选 CMK5003H');
eq('六类水晶头', 'CRJ6050U', '六类水晶头首选 CRJ6050U');
eq('六类屏蔽水晶头', 'CRC6050F', '六类屏蔽水晶头 → CRC6050F');
eq('超五类水晶头', 'CRJ5050U', '超五类水晶头 → CRJ5050U');
eq('六类非屏蔽网线', 'CXC6305D', '六类非屏蔽网线首选 CXC6305D');
eq('超五类非屏蔽网线', 'CXC5305S', '超五类非屏蔽网线 → CXC5305S');
eq('超六类非屏蔽网线', 'CLC6A57', '超六类非屏蔽网线 → CLC6A57');
eq('六类屏蔽网线', 'CX6305FP', '六类屏蔽网线 → CX6305FP（不选非屏蔽）');
eq('六类室外网线', 'LCO-6305', '六类室外网线 → LCO-6305');

console.log('— 配线架 / 理线架 —');
eq('六类24口配线架', 'CNDF624D', '六类24口配线架首选 CNDF624D（不选空架）');
eq('六类48口配线架', 'NDF-648G', '六类48口配线架首选 NDF-648G');
eq('超五类24口配线架', 'CNDF524W', '超五类24口配线架 → CNDF524W');
eq('超五类48口配线架', 'NDF-548', '超五类48口配线架 → NDF-548');
eq('超六类24口配线架', 'CNDF-6A24', '超六类24口配线架 → CNDF-6A24');
eq('网络配线架', 'CNDF624D', '未写规格的网络配线架 → 默认 CNDF624D');
eq('语音配线架', 'CVDF250G', '语音配线架 → CVDF250G');
eq('24口理线架', 'CLXJ024', '24口理线架 → CLXJ024（不被配线架抢走）');
eq('48口理线架', 'CLXJ048', '48口理线架 → CLXJ048');
eq('1U毛刷理线架', 'CLXJ001', '毛刷理线架 → CLXJ001');

console.log('— 光缆 —');
eq('12芯室外单模光缆', 'BGYTA-12C-2KM', '12芯室外单模光缆 → BGYTA-12C-2KM');
eq('12芯单模室外光缆 3000米', 'BGYTA-12C-3KM', '写了 3000 米 → 认 3000米/轴 型号');
eq('24芯室外单模光缆', 'BGYTA-24C-2KM', '24芯 → BGYTA-24C-2KM');
eq('室内1芯皮线光缆', 'BGJX1050', '室内1芯皮线 → BGJX1050');
eq('室外2芯皮线光缆', 'BGJY2050', '室外2芯皮线 → BGJY2050');
eq('室内4芯皮线光缆', 'BGJX4050', '室内4芯皮线 → BGJX4050');

console.log('— 网络跳线 —');
eq('六类网络跳线 1m', 'LC-1201G', '六类1m跳线 → LC-1201G');
eq('六类网络跳线 2米', 'LC-1202G', '六类2米跳线 → LC-1202G');
eq('六类网络跳线 3m', 'LC-1203G', '六类3米跳线 → LC-1203G');
eq('超五类跳线 1m', 'LC-2010C', '超五类1m跳线 → LC-2010C');
eq('超六类跳线 1米', 'LC-16010G', '超六类1米跳线 → LC-16010G');

console.log('— 光纤跳线 / 终端盒 / ODF / 耦合器 / 光模块 / 机柜 —');
eq('SC-SC单模光纤跳线 3米', 'FSC-101X', 'SC-SC单模3米 → FSC-101X（与 FSC-101/1011 同规格时取固化首选）');
eq('LC-LC单模光纤跳线 3米', 'FSC-107A', 'LC-LC单模3米 → FSC-107A');
eq('SC-LC单模光纤跳线 3米', 'FSC-108A', 'SC-LC单模3米 → FSC-108A');
eq('LC-LC多模OM3光纤跳线 3米', 'FOC-1030', 'LC-LC多模OM3 3米 → FOC-1030');
eq('LC-LC单模单芯铠装光纤跳线 1m', 'FLCK-0101', '铠装1m → FLCK-0101');
eq('4口光纤终端盒', 'FBM-104KF', '4口终端盒 → FBM-104KF');
eq('8口光纤终端盒', 'FWBO-108KF', '8口终端盒 → FWBO-108KF');
eq('4口单模SC满配光纤终端盒', 'FWBO-144S-S', '满配4口SC终端盒 → FWBO-144S-S');
eq('24芯ODF光纤配线架', 'ODF-1024', '24芯ODF → ODF-1024');
eq('12芯单模SC束状尾纤', 'FSS-1210', '12芯SC束状尾纤 → FSS-1210');
eq('12芯单模LC束状尾纤', 'FLS-1210', '12芯LC束状尾纤 → FLS-1210');
eq('24芯光缆分纤箱', 'BFQ00024', '24芯分纤箱 → BFQ00024');
eq('SC-SC光纤耦合器', 'OCS-101', 'SC-SC耦合器 → OCS-101');
eq('LC-LC双工耦合器', 'OCL-201', 'LC双工耦合器 → OCL-201');
eq('千兆单模双纤光模块', 'BSFP-SM20', '千兆单模双纤光模块 → BSFP-SM20');
eq('万兆单模双纤光模块', 'BGM0003G', '万兆单模双纤光模块 → BGM0003G');
eq('万兆多模双纤光模块', 'BGM0004G', '万兆多模双纤光模块 → BGM0004G');
eq('千兆电口光模块', 'BGR0125G', '千兆电口光模块 → BGR0125G');
eq('42U网络机柜', 'XC320606', '42U网络机柜 → XC320606');
eq('12U网络机柜', 'CJG1254J', '12U网络机柜 → CJG1254J');
eq('42U服务器机柜', 'CJG4260G', '42U服务器机柜 → CJG4260G');

console.log('— 库外/无品类不猜 —');
ok(pick('半球彩色摄像机') === null, '摄像机（库内 0 款）→ null，不猜');
ok(pick('热镀锌桥架') === null, '桥架/线槽（库内 0 款）→ null，不猜');
ok(placeholderNeedOf('半球彩色摄像机（库外采购·规格待询）') === '', '库外采购行不参与回填');

console.log('— 首选款缺失时回落同规格（反向注入）—');
const no1201 = CATALOG.filter(p => p.model !== 'LC-1201G');
const rb1 = resolveNeedProduct('六类网络跳线 1m', no1201);
ok(rb1 && rb1.model === 'LC-1201A', '首选 LC-1201G 缺失 → 回落同规格 LC-1201A（6类/1米）');
const noCxc = CATALOG.filter(p => p.model !== 'CXC6305D');
const rb2 = resolveNeedProduct('六类非屏蔽网线', noCxc);
ok(rb2 && rb2.model !== 'CXC6305D' && rb2.model !== null && rb2.model !== 'CLC6A57', '首选 CXC6305D 缺失 → 不返回空，也不越级选超六类');
const noOcs = CATALOG.filter(p => p.model !== 'OCS-101');
ok(resolveNeedProduct('SC-SC光纤耦合器', noOcs) === null, 'SC耦合器首选缺失且无同规格 → null（不拿冷接子/保护套管顶替）');
// 反向注入：需求写「屏蔽」绝不能回落到非屏蔽款
ok(pick('超五类屏蔽网线') === 'CL5305FP' && pick('六类屏蔽网线') === 'CX6305FP', '屏蔽需求只选屏蔽款');

console.log('— 整表回填（含新增品类）—');
const input = [
  { model: '12芯室外单模光缆（型号待确认）', qty: 1, note: '' },
  { model: '六类24口配线架（型号待确认）', qty: 2, note: '' },
  { model: 'LC-LC单模光纤跳线 3米（型号待确认）', qty: 10, note: '' },
  { model: '42U网络机柜（型号待确认）', qty: 1, note: '' },
  { model: '半球彩色摄像机（库外采购·规格待询）', qty: 8, note: '库外采购·暂无货，价格待询' }
];
const res = fillPlaceholderItems(input, {}, CATALOG);
const ms = res.items.map(x => x.model);
ok(res.changed === true && ms.length === 5, '新增品类占位行整表回填 changed=true');
ok(ms[0] === 'BGYTA-12C-2KM' || ms[0] === 'BGYTA-12-2KM', '光缆占位行回填成库内 12 芯型号');
ok(ms[1] === 'CNDF624D' && ms[2] === 'FSC-107A' && ms[3] === 'XC320606', '配线架/光纤跳线/机柜占位行回填正确');
ok(ms[4] === input[4].model, '库外采购行原样保留');

console.log('— 接线静态断言 —');
ok(/const PREFERRED_MODELS = \[/.test(IDX) && /function preferredModelOf\(kind, t\)/.test(IDX), 'aiChat 内置固化首选表与取款函数');
ok(/if \(pref && String\(p\.model \|\| ''\)\.toUpperCase\(\) === pref\.toUpperCase\(\)\) score \+= 50;/.test(IDX), '首选款在评分中加权（库内缺失自然回落）');
ok(/v1\.8\.153 起覆盖到 光缆\/配线架\/理线架\/网络跳线\/光纤跳线\/终端盒·ODF\/耦合器\/光模块\/机柜/.test(IDX), '注释注明覆盖品类范围');
const RULES_A = fs.readFileSync(path.join(ROOT, 'cloudfunctions/aiChat/_rules.js'), 'utf8');
const RULES_C = fs.readFileSync(path.join(ROOT, 'cloudfunctions/aiConfig/_rules.js'), 'utf8');
ok(RULES_A === RULES_C && /固化默认款/.test(RULES_A) && /CNDF624D/.test(RULES_A) && /BGYTA-12C-2KM/.test(RULES_A), '两份 _rules.js 一致且含固化默认款清单');
const i93 = IDX.indexOf('9.3 【布线品类必须给库内真实型号');
ok(i93 > 0 && /固化默认款/.test(IDX.slice(i93, i93 + 4000)) && /BGYTA-12C-2KM/.test(IDX.slice(i93, i93 + 4000)), '干净基线 9.3 同步固化默认款清单');
const prefInText = ['CSIP301H', 'CMK6003H', 'CRJ6050U', 'CXC6305D', 'CNDF624D', 'CLXJ024', 'BGYTA-12C-2KM', 'FSC-101X', 'FBM-104KF', 'OCS-101', 'BSFP-SM20', 'XC320606'];
ok(prefInText.every(m => RULES_A.indexOf(m) >= 0), '规则清单覆盖 面板/模块/水晶头/网线/配线架/理线架/光缆/光纤跳线/终端盒/耦合器/光模块/机柜 代表型号');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
