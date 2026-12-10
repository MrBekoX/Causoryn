<?php
define('COMPAT_SLUGGER', true);
class Slugger { public static function slug(string $t): string { return 'other:' . $t; } }
