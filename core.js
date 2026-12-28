/* core.js - 座標轉換核心引擎 */

// --- PROJ4JS Definitions ---
proj4.defs("EPSG:3828","+proj=tmerc +lat_0=0 +lon_0=121 +k=0.9999 +x_0=250000 +y_0=0 +ellps=aust_SA +towgs84=-752,-358,-179,-0.0000011698,0.0000018398,0.0000009822,0.00002329 +units=m +no_defs");
proj4.defs("EPSG:3826","+proj=tmerc +lat_0=0 +lon_0=121 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs");

const TAIPOWER_ZONES = {
    'A':[170000,2750000],'B':[250000,2750000],'C':[330000,2750000],
    'D':[170000,2700000],'E':[250000,2700000],'F':[330000,2700000],
    'G':[170000,2650000],'H':[250000,2650000],'J':[330000,2650000],
    'K':[170000,2600000],'L':[250000,2600000],'M':[330000,2600000],
    'N':[170000,2550000],'O':[250000,2550000],'P':[330000,2550000],
    'Q':[170000,2500000],'R':[250000,2500000],'T':[330000,2500000],
    'U':[170000,2450000],'V':[250000,2450000],'W':[330000,2450000]
};
const C2N={'A':0,'B':1,'C':2,'D':3,'E':4,'F':5,'G':6,'H':7};
const N2C='ABCDEFGH';
const N2CY='ABCDE';

function parseTaipowerGrid(grid){
    grid=grid.toUpperCase().replace(/\s/g,'');
    if(!/^[A-Z]\d{4}[A-H][A-E]\d{2}(\d{2})?$/.test(grid)) return null;
    const zone=grid.charAt(0);
    if(!TAIPOWER_ZONES[zone]) return null;
    const[oX,oY]=TAIPOWER_ZONES[zone];
    const pp=parseInt(grid.substring(1,3),10), qq=parseInt(grid.substring(3,5),10);
    const xc=C2N[grid.charAt(5)], yc=C2N[grid.charAt(6)];
    const t=parseInt(grid.charAt(7),10), u=parseInt(grid.charAt(8),10);
    let v=0,w=0;
    if(grid.length===11){v=parseInt(grid.charAt(9),10);w=parseInt(grid.charAt(10),10);}
    return{x:oX+pp*800+xc*100+t*10+v, y:oY+qq*500+yc*100+u*10+w};
}

function twd67ToTaipower(x,y){
    for(const[zone,[oX,oY]] of Object.entries(TAIPOWER_ZONES)){
        if(x>=oX && x<oX+80000 && y>=oY && y<oY+50000){
            let dx=x-oX, dy=y-oY;
            const pp=Math.floor(dx/800); dx-=pp*800;
            const qq=Math.floor(dy/500); dy-=qq*500;
            const xc=Math.min(Math.floor(dx/100),7); dx-=xc*100;
            const yc=Math.min(Math.floor(dy/100),4); dy-=yc*100;
            const t=Math.min(Math.floor(dx/10),9); dx-=t*10;
            const u=Math.min(Math.floor(dy/10),9); dy-=u*10;
            const v=Math.min(Math.floor(dx),9), w=Math.min(Math.floor(dy),9);
            const pp2=String(pp).padStart(2,'0'), qq2=String(qq).padStart(2,'0');
            const short=`${zone}${pp2}${qq2}${N2C[xc]}${N2CY[yc]}${t}${u}`;
            const long=short+`${v}${w}`;
            return{short,long};
        }
    }
    return null;
}

function convertAny(val, fromSys, toSys){
    let wX,wY; // WGS84 lng,lat
    val=val.trim();
    // Step 1: parse input to WGS84
    if(fromSys==='taipower'){
        const tp=parseTaipowerGrid(val);
        if(!tp) return{error:'無效的台電圖號格式'};
        const r=proj4("EPSG:3828","WGS84",[tp.x,tp.y]);
        wX=r[0];wY=r[1];
    } else if(fromSys==='twd67_tm2'){
        const p=val.split(/[,\s]+/).map(Number);
        if(p.length<2||isNaN(p[0])||isNaN(p[1])) return{error:'格式錯誤，請輸入 E,N'};
        const r=proj4("EPSG:3828","WGS84",[p[0],p[1]]);
        wX=r[0];wY=r[1];
    } else if(fromSys==='twd97_tm2'){
        const p=val.split(/[,\s]+/).map(Number);
        if(p.length<2||isNaN(p[0])||isNaN(p[1])) return{error:'格式錯誤，請輸入 E,N'};
        const r=proj4("EPSG:3826","WGS84",[p[0],p[1]]);
        wX=r[0];wY=r[1];
    } else if(fromSys==='wgs84_dd'){
        const p=val.split(/[,\s]+/).map(Number);
        if(p.length<2||isNaN(p[0])||isNaN(p[1])) return{error:'格式錯誤，請輸入 lat,lng'};
        wY=p[0];wX=p[1];
    } else if(fromSys==='wgs84_dms'){
        const nums=val.match(/[\d.]+/g);
        if(!nums||nums.length<6) return{error:'格式錯誤，請輸入 DD°MM\'SS" DD°MM\'SS"'};
        wY=parseFloat(nums[0])+parseFloat(nums[1])/60+parseFloat(nums[2])/3600;
        wX=parseFloat(nums[3])+parseFloat(nums[4])/60+parseFloat(nums[5])/3600;
    } else if(fromSys==='twd67_latlon'){
        const p=val.split(/[,\s]+/).map(Number);
        if(p.length<2||isNaN(p[0])||isNaN(p[1])) return{error:'格式錯誤'};
        // TWD67 geographic -> WGS84: approximate shift
        wY=p[0]; wX=p[1];
        // Use proj4 via TM2 round-trip for better accuracy
        const tm2=proj4("WGS84","EPSG:3828",[wX,wY]);
        const r=proj4("EPSG:3828","WGS84",tm2);
        wX=r[0];wY=r[1];
    } else if(fromSys==='twd97_latlon'){
        const p=val.split(/[,\s]+/).map(Number);
        if(p.length<2||isNaN(p[0])||isNaN(p[1])) return{error:'格式錯誤'};
        wY=p[0];wX=p[1]; // TWD97≈WGS84
    } else {
        return{error:'不支援的座標系統'};
    }

    // Step 2: convert WGS84 to target
    const t67=proj4("WGS84","EPSG:3828",[wX,wY]);
    const t97=proj4("WGS84","EPSG:3826",[wX,wY]);
    const tp=twd67ToTaipower(t67[0],t67[1]);

    function toDMS(dd){
        const d=Math.floor(Math.abs(dd));
        const m=Math.floor((Math.abs(dd)-d)*60);
        const s=((Math.abs(dd)-d)*60-m)*60;
        return `${d}°${String(m).padStart(2,'0')}'${s.toFixed(2)}"`;
    }

    const results={
        wgs84_dd:`${wY.toFixed(6)},${wX.toFixed(6)}`,
        wgs84_dms:`${toDMS(wY)}N ${toDMS(wX)}E`,
        twd67_tm2:`${t67[0].toFixed(2)},${t67[1].toFixed(2)}`,
        twd97_tm2:`${t97[0].toFixed(2)},${t97[1].toFixed(2)}`,
        taipower: tp ? tp.short : '超出範圍',
        taipower_long: tp ? tp.long : '超出範圍',
        lat:wY, lng:wX
    };

    if(toSys){
        return{value:results[toSys]||results.wgs84_dd, all:results};
    }
    return{all:results, lat:wY, lng:wX};
}

/**
 * 智慧辨識座標格式 (Smart Recognition)
 * @param {string} input 使用者輸入字串
 * @returns {Object|null} 辨識結果
 */
function guessCoordinateSystem(input) {
    if (!input) return null;
    const str = input.trim().toUpperCase().replace(/\s+/g, ' ');
    
    // 1. 台電圖號 (Grid) - 9碼或11碼
    const gridRegex = /^[A-Z]\d{4}[A-H][A-E]\d{2}(\d{2})?$/;
    if (gridRegex.test(str.replace(/\s/g, ''))) {
        const r = convertAny(str, 'taipower');
        if (!r.error) return { type: 'grid', value: str, lat: r.lat, lng: r.lng, label: '台電圖號' };
    }

    // 2. WGS84 經緯度 (例如: 25.123, 121.456)
    // 正規表達式支援: "25.123 121.456", "25.123, 121.456"
    const wgsRegex = /^(\d{2}\.\d+)[,\s]+(\d{3}\.\d+)$/;
    const wgsMatch = str.match(wgsRegex);
    if (wgsMatch) {
        const lat = parseFloat(wgsMatch[1]);
        const lng = parseFloat(wgsMatch[2]);
        // 台灣範圍限制
        if (lat >= 21 && lat <= 27 && lng >= 118 && lng <= 124) {
            return { type: 'wgs84', value: `${lat}, ${lng}`, lat, lng, label: 'WGS84 座標' };
        }
    }

    // 3. TM2 座標 (6碼與7碼，例如 250000 2750000)
    const tm2Regex = /^(\d{6})[,\s]+(\d{7})$/;
    const tm2Match = str.match(tm2Regex);
    if (tm2Match) {
        const x = parseFloat(tm2Match[1]);
        const y = parseFloat(tm2Match[2]);
        // 嘗試轉為 TWD67 或 TWD97 (預設嘗試 67)
        const r = convertAny(`${x},${y}`, 'twd67_tm2');
        if (!r.error) return { type: 'tm2', value: `${x}, ${y}`, lat: r.lat, lng: r.lng, label: 'TM2 (TWD67) 座標' };
    }

    return null;
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        TAIPOWER_ZONES,
        parseTaipowerGrid,
        twd67ToTaipower,
        convertAny,
        guessCoordinateSystem
    };
}

