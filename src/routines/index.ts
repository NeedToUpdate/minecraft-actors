// The shared routine catalogue. Every actor gets all of these; personality never removes one.
import { peekChest } from './peek.ts';
import { collectForRoutine } from './collect.ts';
import { smoothLand } from './land.ts';
import { putSignRoutine } from './signs.ts';
import type { ActorRoutine } from '../env.ts';
import type { GameData } from '../gamedata.ts';
import { craftRoutine, exploreRoutine, gatherRoutine, goTo, huntRoutine, transfer } from './basic.ts';
import { build, takeDown } from './build.ts';
import { farm, harvestFields, plantFlowers, plantTrees, roadRoutine, waterPlot, waterPool } from './farm.ts';
import { claimHome, deliver, fetchRoutine, stashRoutine, getFoodRoutine, dropOff } from './home.ts';
import { leaveMine, quarry, stripMineRoutine, spelunkRoutine } from './mine.ts';
import { macro, sleepRoutine, smeltRoutine, lightUpRoutine } from './more.ts';
import { settle, tidy, townBuild, townWallRoutine, coverHoles, furnish } from './town.ts';
import { breed, cullPen, leadAnimals } from './ranch.ts';
import { armourUp, gearUpRoutine, supplyTown } from './gear.ts';
import { prepareRoutine } from './prepare.ts';
import { fight, follow, giveRoutine, pickUp, brawl } from './social.ts';
import { shelter } from './shelter.ts';

export function buildRoutines(game: GameData): Map<string, ActorRoutine> {
  const list: ActorRoutine[] = [goTo, gatherRoutine(game), craftRoutine(game), prepareRoutine(game), huntRoutine(game), exploreRoutine(game), shelter, transfer,
    build, smeltRoutine(game), sleepRoutine(game), giveRoutine(game), pickUp, follow, fight, macro, stripMineRoutine(game), spelunkRoutine(game), leaveMine, quarry, supplyTown, coverHoles, furnish, smoothLand, dropOff, takeDown, brawl, peekChest, collectForRoutine(game), putSignRoutine(game),
    claimHome, stashRoutine(game), fetchRoutine, farm, plantTrees, waterPlot, waterPool, plantFlowers, roadRoutine(game), lightUpRoutine(game), townWallRoutine(game), getFoodRoutine(game), gearUpRoutine(game), armourUp, deliver, tidy, townBuild, settle, harvestFields, leadAnimals, breed, cullPen];
  return new Map(list.map((r) => [r.name, r]));
}
