/**
 * The English singular rules of the Doctrine inflector, which `Illuminate\Support\Str::singular` uses to name the parameter of a resource route (`photos` gives `{photo}`).
 * The tables are the ones of `doctrine/inflector` 2.x (`Rules\English\Inflectible::getSingular()`, `Uninflected::getSingular()` and the flipped `getIrregular()`), applied in the order of
 * `RulesetInflector`: an uninflected word is kept, then an irregular word is replaced, then the first regular rule that matches rewrites the word. Patterns are case-insensitive;
 * a back reference to a group the pattern does not have is empty, as in PCRE.
 */

/** The regular rules: a pattern and its replacement, tried in order. */
const REGULAR: ReadonlyArray<readonly [string, string]> = [
  ["(s)tatuses$", "\\1\\2tatus"],
  ["(s)tatus$", "\\1\\2tatus"],
  ["(c)ampus$", "\\1\\2ampus"],
  ["^(.*)(menu)s$", "\\1\\2"],
  ["(quiz)zes$", "\\1"],
  ["(matr)ices$", "\\1ix"],
  ["(vert|ind)ices$", "\\1ex"],
  ["^(ox)en", "\\1"],
  ["(alias)(es)*$", "\\1"],
  ["(buffal|her|potat|tomat|volcan)oes$", "\\1o"],
  ["(alumn|bacill|cact|foc|fung|nucle|radi|stimul|syllab|termin|viri?)i$", "\\1us"],
  ["([ftw]ax)es", "\\1"],
  ["(analys|ax|cris|test|thes)es$", "\\1is"],
  ["(shoe|slave)s$", "\\1"],
  ["(o)es$", "\\1"],
  ["ouses$", "ouse"],
  ["([^a])uses$", "\\1us"],
  ["([m|l])ice$", "\\1ouse"],
  ["(x|ch|ss|sh)es$", "\\1"],
  ["(m)ovies$", "\\1\\2ovie"],
  ["(s)eries$", "\\1\\2eries"],
  ["([^aeiouy]|qu)ies$", "\\1y"],
  ["([lr])ves$", "\\1f"],
  ["(tive)s$", "\\1"],
  ["(hive)s$", "\\1"],
  ["(drive)s$", "\\1"],
  ["(dive)s$", "\\1"],
  ["(olive)s$", "\\1"],
  ["([^fo])ves$", "\\1fe"],
  ["(^analy)ses$", "\\1sis"],
  ["(analy|diagno|^ba|(p)arenthe|(p)rogno|(s)ynop|(t)he)ses$", "\\1\\2sis"],
  ["(tax)a$", "\\1on"],
  ["(c)riteria$", "\\1riterion"],
  ["([ti])a(?<!regatta)$", "\\1um"],
  ["(p)eople$", "\\1\\2erson"],
  ["(m)en$", "\\1an"],
  ["(c)hildren$", "\\1\\2hild"],
  ["(f)eet$", "\\1oot"],
  ["(n)ews$", "\\1\\2ews"],
  ["eaus$", "eau"],
  ["^tights$", "tights"],
  ["^shorts$", "shorts"],
  ["s$", ""],
];

/** Words (and word patterns) that are kept as they are, separated by commas. */
const UNINFLECTED = (
  "\\w+media,advice,aircraft,amoyese,art,audio,baggage,bison,borghese,bream,breeches,britches,buffalo,butter,cantus,carp,cattle,chassis,clippers,clothing," +
  "coal,cod,coitus,compensation,congoese,contretemps,coreopsis,corps,cotton,data,debris,deer,diabetes,djinn,education,eland,elk,emoji,equipment,evidence," +
  "faroese,feedback,fish,flounder,flour,foochowese,food,furniture,gallows,genevese,genoese,gilbertese,gold,headquarters,herpes,hijinks,homework," +
  "hottentotese,impatience,information,innings,jackanapes,jeans,jedi,kin,kiplingese,knowledge,kongoese,leather,love,lucchese,luggage,mackerel,Maltese," +
  "management,metadata,mews,money,moose,mumps,music,nankingese,news,nexus,niasese,nutrition,offspring,oil,patience,pekingese,piedmontese,pincers," +
  "pistoiese,plankton,pliers,pokemon,police,polish,portuguese,proceedings,progress,rabies,rain,research,rhinoceros,rice,salmon,sand,sarawakese,scissors," +
  "sea[- ]bass,series,shavese,shears,sheep,siemens,silk,sms,soap,social media,spam,species,staff,sugar,swine,talent,toothpaste,traffic,travel,trousers," +
  "trout,tuna,us,vermontese,vinegar,weather,wenchowese,wheat,whiting,wildebeest,wood,wool,yengeese,.*ss,clothes,data,fascia,fuchsia,galleria,mafia," +
  "militia,pants,petunia,sepia,trivia,utopia"
).split(",");

/** Plural words with another singular than the rules give, as `plural=singular` pairs separated by commas. */
const IRREGULAR = new Map(
  (
    "abuses=abuse,algae=alga,atlases=atlas,avalanches=avalanche,axes=axe,beefs=beef,blouses=blouse,brothers=brother,brownies=brownie,caches=cache," +
    "cafes=cafe,canvases=canvas,caves=cave,chateaux=chateau,children=child,cookies=cookie,corpuses=corpus,cows=cow,criteria=criterion,curricula=curriculum," +
    "curves=curve,demos=demo,dice=die,dominoes=domino,echoes=echo,emphases=emphasis,epochs=epoch,foes=foe,feet=foot,fungi=fungus,ganglions=ganglion," +
    "gases=gas,genies=genie,genera=genus,geese=goose,graffiti=graffito,graves=grave,hippopotami=hippopotamus,hoaxes=hoax,hoofs=hoof,humans=human," +
    "irises=iris,larvae=larva,leaves=leaf,lenses=lens,loaves=loaf,men=man,media=medium,memoranda=memorandum,monies=money,mongooses=mongoose,mottoes=motto," +
    "moves=move,mythoi=mythos,neuroses=neurosis,niches=niche,niveaux=niveau,nuclei=nucleus,numina=numen,nurseries=nursery,oases=oasis,occiputs=occiput," +
    "octopuses=octopus,opuses=opus,oxen=ox,passersby=passerby,penises=penis,people=person,plateaux=plateau,runners-up=runner-up,safes=safe,saves=save," +
    "sexes=sex,sieves=sieve,soliloquies=soliloquy,sons-in-law=son-in-law,stadiums=stadium,syllabi=syllabus,testes=testis,thieves=thief,teeth=tooth," +
    "tornadoes=tornado,trilbys=trilby,turfs=turf,valves=valve,volcanoes=volcano,waves=wave,zombies=zombie"
  )
    .split(",")
    .map((pair) => pair.split("=") as [string, string]),
);

const UNINFLECTED_PATTERN = new RegExp(`^(?:${UNINFLECTED.join("|")})$`, "iu");
const REGULAR_RULES = REGULAR.map(([pattern, replacement]) => ({ pattern: new RegExp(pattern, "iu"), replacement }));

/** The replacement of a rule with its back references (`\\1`) filled in; a group that did not take part gives nothing. */
function expand(replacement: string, match: RegExpExecArray): string {
  return replacement.replace(/\\(\d)/gu, (_whole, digit: string) => match[Number(digit)] ?? "");
}

/** `Str::singular` of an ASCII word: the singular form the framework names a resource parameter with. */
export function singular(word: string): string {
  if (word === "") return "";
  if (UNINFLECTED_PATTERN.test(word)) return word;
  const lower = word.toLowerCase();
  const irregular = IRREGULAR.get(lower);
  if (irregular !== undefined) return lower[0] === word[0] ? irregular : `${irregular.charAt(0).toUpperCase()}${irregular.slice(1)}`;
  for (const rule of REGULAR_RULES) {
    const match = rule.pattern.exec(word);
    if (match !== null) return word.slice(0, match.index) + expand(rule.replacement, match) + word.slice(match.index + match[0].length);
  }
  return word;
}
