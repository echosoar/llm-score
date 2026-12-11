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

const dominanceByModel = new Map();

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

    const sameRanksModels = {};
    data.models.forEach(otherModel => {
        if (otherModel.model === model.model) {
            return;
        }
        let aWinScore = 0;
        let aWinCount = 0;
        let bWinScore = 0;
        let bWinCount = 0;
        data.benchmarks.forEach(benchmark => {
            const aScore = benchmark.scores[model.model];
            const bScore = benchmark.scores[otherModel.model];
            if (aScore === undefined || bScore === undefined) return;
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
        if (aWinCount != bWinCount) {
            sameRanksModels[otherModel.model] = aWinCount - bWinCount;
        } else if (aWin != bWin) {
            sameRanksModels[otherModel.model] = aWin - bWin;
        }
    });
    const rankModels = Object.keys(sameRanksModels);
    model.betterThanCurrentModels = rankModels.filter(m => sameRanksModels[m] < 0);
    dominanceByModel.set(model.model, sameRanksModels);
});


// sort：拓扑排序，以直接胜负关系建图，从弱到强；成环时保留证据更强的边
const modelNames = data.models.map(model => model.model);
const nameToModel = new Map(data.models.map(model => [model.model, model]));
const outEdges = new Map(modelNames.map(name => [name, new Set()])); // name 战胜的模型
const edgeStrengths = new Map(modelNames.map(name => [name, new Map()]));
const beatersCount = new Map(modelNames.map(name => [name, 0])); // 战胜 name 的模型数

data.models.forEach(model => {
    model.betterThanCurrentModels.forEach(beater => {
        outEdges.get(beater).add(model.model);
        edgeStrengths.get(beater).set(
            model.model,
            -dominanceByModel.get(model.model)[beater]
        );
        beatersCount.set(model.model, beatersCount.get(model.model) + 1);
    });
});

const placed = new Set();
const sortedNames = [];
const remainingOutCount = name =>
    [...outEdges.get(name)].filter(target => !placed.has(target)).length;

const findCyclicComponents = unplaced => {
    const unplacedSet = new Set(unplaced);
    const visitedAt = new Map();
    const lowLinks = new Map();
    const stack = [];
    const onStack = new Set();
    const components = [];
    let visitIndex = 0;

    const visit = name => {
        visitedAt.set(name, visitIndex);
        lowLinks.set(name, visitIndex);
        visitIndex += 1;
        stack.push(name);
        onStack.add(name);

        outEdges.get(name).forEach(target => {
            if (!unplacedSet.has(target)) return;
            if (!visitedAt.has(target)) {
                visit(target);
                lowLinks.set(name, Math.min(lowLinks.get(name), lowLinks.get(target)));
            } else if (onStack.has(target)) {
                lowLinks.set(name, Math.min(lowLinks.get(name), visitedAt.get(target)));
            }
        });

        if (lowLinks.get(name) !== visitedAt.get(name)) return;
        const component = [];
        let target;
        do {
            target = stack.pop();
            onStack.delete(target);
            component.push(target);
        } while (target !== name);

        if (component.length > 1 || outEdges.get(name).has(name)) {
            components.push(component);
        }
    };

    unplaced.forEach(name => {
        if (!visitedAt.has(name)) visit(name);
    });
    return components;
};

const removeWeakestCycleEdge = unplaced => {
    let weakestEdge;
    findCyclicComponents(unplaced).forEach(component => {
        const members = new Set(component);
        component.forEach(source => {
            outEdges.get(source).forEach(target => {
                if (!members.has(target)) return;
                const strength = edgeStrengths.get(source).get(target);
                const candidate = { source, target, strength };
                if (!weakestEdge || candidate.strength < weakestEdge.strength ||
                    (candidate.strength === weakestEdge.strength &&
                        `${candidate.source}\0${candidate.target}` < `${weakestEdge.source}\0${weakestEdge.target}`)) {
                    weakestEdge = candidate;
                }
            });
        });
    });

    if (!weakestEdge) {
        throw new Error('Unable to break model ranking cycle');
    }
    outEdges.get(weakestEdge.source).delete(weakestEdge.target);
};

while (placed.size < modelNames.length) {
    const unplaced = modelNames.filter(name => !placed.has(name));
    const candidates = unplaced.filter(name => remainingOutCount(name) === 0);
    if (!candidates.length) {
        removeWeakestCycleEdge(unplaced);
        continue;
    }
    candidates.sort((a, b) =>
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
