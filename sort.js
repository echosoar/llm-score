const fs = require('node:fs');
const path = require('node:path');

const inputPath = path.join(__dirname, 'data.json');

const outputPath = path.join(__dirname, 'score.json');
const data = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
const scorePi = 2.65;

// strip from
data.benchmarks.forEach(benchmark => {
  const newScores = {};
  const fromSources = {};
  Object.keys(benchmark.scores).forEach(modelName => {
    const newModelName = modelName.replace(/\(.*\)/, '').trim();
    newScores[newModelName] = benchmark.scores[modelName];
    const fromMatch = modelName.match(/\(from\s+(.+)\)/i);
    if (fromMatch) {
      fromSources[newModelName] = fromMatch[1].trim();
    }
  });
  benchmark.scores = newScores;
  if (Object.keys(fromSources).length) {
    benchmark.fromSources = fromSources;
  }
});

// 归一化强度的平滑项：共同评测越少，强度压得越低
const strengthSmoothing = 4;
const victories = [];

data.models.forEach(model => {
    const currentBenchmarksScores = {};
    data.benchmarks.forEach(benchmark => {
        const aScore = benchmark.scores[model.model];
        if (aScore !== undefined) {
            currentBenchmarksScores[benchmark.name] = aScore;
        }
    });
    model.currentBenchmarksScores = currentBenchmarksScores;

    const currentBenchmarksFrom = {};
    data.benchmarks.forEach(benchmark => {
        const from = benchmark.fromSources?.[model.model];
        if (from !== undefined) {
            currentBenchmarksFrom[benchmark.name] = from;
        }
    });
    if (Object.keys(currentBenchmarksFrom).length) {
        model.currentBenchmarksFrom = currentBenchmarksFrom;
    }

    const betterThanCurrentModels = [];
    data.models.forEach(otherModel => {
        if (otherModel.model === model.model) {
            return;
        }
        let aWinScore = 0;
        let aWinCount = 0;
        let bWinScore = 0;
        let bWinCount = 0;
        let sharedCount = 0;
        data.benchmarks.forEach(benchmark => {
            const aScore = benchmark.scores[model.model];
            const bScore = benchmark.scores[otherModel.model];
            if (aScore === undefined || bScore === undefined) return;
            sharedCount += 1;
            const midScore = (aScore + bScore) / 2;
            if (aScore > bScore) {
                aWinScore += (aScore - bScore) / midScore;
                aWinCount += 1;
            } else if (bScore > aScore) {
                bWinScore += (bScore - aScore) / midScore;
                bWinCount += 1;
            }
        });
        let  aWin = aWinCount ? aWinScore / aWinCount : 0;
        let  bWin = bWinCount ? bWinScore / bWinCount : 0;
        // 强度 = 净胜场 / (共同评测数 + 平滑项)；胜场持平时强度为 0，由平均分差决定胜负
        const strength = (bWinCount - aWinCount) / (sharedCount + strengthSmoothing);
        const margin = bWin - aWin;
        if (strength > 0 || (strength === 0 && margin > 0)) {
            betterThanCurrentModels.push(otherModel.model);
            victories.push({ winner: otherModel.model, loser: model.model, strength, margin });
        }
    });
    model.betterThanCurrentModels = betterThanCurrentModels;
});


// sort：Ranked Pairs。按证据从强到弱加入胜负关系，会成环的跳过，再对得到的无环图做拓扑排序（从弱到强）
const modelNames = data.models.map(model => model.model);
const nameToModel = new Map(data.models.map(model => [model.model, model]));
const outEdges = new Map(modelNames.map(name => [name, new Set()])); // name 战胜的模型
const beatersCount = new Map(data.models.map(model => [model.model, model.betterThanCurrentModels.length])); // 战胜 name 的模型数

const canReach = (from, to) => {
    const visited = new Set([from]);
    const stack = [from];
    while (stack.length) {
        const name = stack.pop();
        if (name === to) return true;
        outEdges.get(name).forEach(target => {
            if (visited.has(target)) return;
            visited.add(target);
            stack.push(target);
        });
    }
    return false;
};

const victoryKey = victory => `${victory.winner}\0${victory.loser}`;
victories.sort((a, b) =>
    b.strength - a.strength || b.margin - a.margin || victoryKey(a).localeCompare(victoryKey(b)));
victories.forEach(({ winner, loser }) => {
    if (!canReach(loser, winner)) {
        outEdges.get(winner).add(loser);
    }
});

const hasScores = name => Object.keys(nameToModel.get(name).currentBenchmarksScores).length > 0;
const placed = new Set();
const sortedNames = [];
const remainingOutCount = name =>
    [...outEdges.get(name)].filter(target => !placed.has(target)).length;

while (placed.size < modelNames.length) {
    const unplaced = modelNames.filter(name => !placed.has(name));
    const candidates = unplaced.filter(name => remainingOutCount(name) === 0);
    // 没有任何评测数据的模型没有胜负关系，固定排在最弱端
    candidates.sort((a, b) =>
        hasScores(a) - hasScores(b) ||
        beatersCount.get(b) - beatersCount.get(a) || a.localeCompare(b, 'zh-CN'));
    const next = candidates[0];
    placed.add(next);
    sortedNames.push(next);
}

data.models = sortedNames.map(name => nameToModel.get(name));

const sortedModels = [];

data.models.forEach((cur, index) => {
    if (index === 0) {
        cur.rank = scorePi;
        sortedModels.push({
            modelInfo: cur,
            rank: cur.rank
        });
        return;
    }

    const prev = data.models[index - 1];

    let curWinScore = 0;
    let curWinCount = 0;

    data.benchmarks.forEach(benchmark => {
        let curScore = benchmark.scores[cur.model];
        let prevScore = benchmark.scores[prev.model];
        if (curScore === undefined || prevScore === undefined) return;
        if (curScore > prevScore) {
            curWinScore += (curScore - prevScore) / prevScore;
            curWinCount += 1;
        }
    });

    if (curWinCount === 0) {
        cur.rank = prev.rank;
    } else {
        cur.rank = prev.rank + (curWinScore / curWinCount) * scorePi;
    }
    sortedModels.push({
        modelInfo: cur,
        rank: cur.rank
    });
});

const updatedAt = new Date();

fs.writeFileSync(outputPath, JSON.stringify({
    benchmarks: data.benchmarks,
    models: sortedModels,
    priceMap: data.priceMap,
    icons: data.icons,
    updatedAt: updatedAt.toISOString()
}, null, 2));

// 更新 readme.md 中的最后更新时间
const readmePath = path.join(__dirname, 'readme.md');
const pad = n => String(n).padStart(2, '0');
const updatedAtText = `${updatedAt.getUTCFullYear()}-${pad(updatedAt.getUTCMonth() + 1)}-${pad(updatedAt.getUTCDate())} ${pad(updatedAt.getUTCHours())}:${pad(updatedAt.getUTCMinutes())}:${pad(updatedAt.getUTCSeconds())} UTC`;
const timeLine = `最后更新时间：${updatedAtText}`;
let readme = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : '';
if (/^最后更新时间：.*$/m.test(readme)) {
    readme = readme.replace(/^最后更新时间：.*$/m, timeLine);
} else {
    readme = readme.replace(/\s*$/, '') + `\n\n---\n\n${timeLine}\n`;
}
fs.writeFileSync(readmePath, readme);
