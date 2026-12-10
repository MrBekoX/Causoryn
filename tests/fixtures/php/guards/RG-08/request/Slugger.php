<?php

if (defined('COMPAT_SLUGGER')) {
    return;
}
define('COMPAT_SLUGGER', true);

class Slugger
{
    public static function slug(string $t): string { return 'plugin:' . $t; }
}
