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

// 单项评测相对分差的上限，避免个别评测的大幅领先决定整体结果
const marginCap = 0.2;
// 共同评测数达到该值的胜负关系优先确定名次，不足的只用于排定还没有先后关系的模型
const minSharedCount = 2;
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
        let winCount = 0;
        let loseCount = 0;
        let sharedCount = 0;
        let marginSum = 0;
        data.benchmarks.forEach(benchmark => {
            const aScore = benchmark.scores[model.model];
            const bScore = benchmark.scores[otherModel.model];
            if (aScore === undefined || bScore === undefined) return;
            const margin = (bScore - aScore) / ((aScore + bScore) / 2 || 1);
            sharedCount += 1;
            if (margin > 0) winCount += 1;
            if (margin < 0) loseCount += 1;
            marginSum += Math.max(-marginCap, Math.min(marginCap, margin));
        });
        if (!sharedCount) return;
        // 胜场多者胜；胜场持平时看限幅后的平均分差。强度为限幅后的平均分差
        const strength = marginSum / sharedCount;
        if (winCount > loseCount || (winCount === loseCount && strength > 0)) {
            betterThanCurrentModels.push(otherModel.model);
            victories.push({ winner: otherModel.model, loser: model.model, strength, sharedCount });
        }
    });
    model.betterThanCurrentModels = betterThanCurrentModels;
});


// sort：Ranked Pairs。按强度从大到小确认胜负关系，与已确认关系成环的跳过
const modelNames = data.models.map(model => model.model);
const nameToModel = new Map(data.models.map(model => [model.model, model]));
const outEdges = new Map(modelNames.map(name => [name, new Set()])); // name 战胜的模型
const beatersCount = new Map(data.models.map(model => [model.model, model.betterThanCurrentModels.length])); // 战胜 name 的模型数
const hasScores = name => Object.keys(nameToModel.get(name).currentBenchmarksScores).length > 0;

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

victories.sort((a, b) =>
    (b.sharedCount >= minSharedCount) - (a.sharedCount >= minSharedCount) ||
    b.strength - a.strength ||
    a.winner.localeCompare(b.winner) || a.loser.localeCompare(b.loser));
victories.forEach(({ winner, loser }) => {
    if (!canReach(loser, winner)) {
        outEdges.get(winner).add(loser);
    }
});

// 从强到弱做拓扑排序；没有任何评测数据的模型排在最后
const remaining = new Set(modelNames);
const strongestFirst = [];
while (remaining.size) {
    const beaten = new Set();
    remaining.forEach(name => outEdges.get(name).forEach(target => beaten.add(target)));
    const [next] = [...remaining]
        .filter(name => !beaten.has(name))
        .sort((a, b) => hasScores(b) - hasScores(a) ||
            beatersCount.get(a) - beatersCount.get(b) || a.localeCompare(b));
    remaining.delete(next);
    strongestFirst.push(next);
}
// 下面的分数从弱到强累加
const sortedNames = strongestFirst.reverse();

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
