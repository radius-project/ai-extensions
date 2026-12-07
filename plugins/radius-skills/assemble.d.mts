export interface SkillSource {
  readonly skillsDir: string;
  readonly sharedDir: string;
  readonly layout: Readonly<Record<string, readonly string[]>>;
  /** Shared files that do not live in sharedDir, by name. */
  readonly files?: Readonly<Record<string, string>>;
}

/** The source that assembleSkills reads. */
export declare const SOURCE: SkillSource;

/** The path of the shared file `name` in `source`. */
export declare function sharedFile(source: SkillSource, name: string): string;

/** The problems that stop the skill folder `dir` from running on its own. */
export declare function checkSkillFolder(dir: string): string[];

/** Assembles the skills of `source` into `outDir` and returns their names. */
export declare function assemble(source: SkillSource, outDir: string): string[];

/** Assembles this plugin's skills into `outDir` and returns their names. */
export declare function assembleSkills(outDir: string): string[];
