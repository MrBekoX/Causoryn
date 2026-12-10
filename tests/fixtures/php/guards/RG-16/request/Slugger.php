<?php

if (! class_exists('Slugger', false)) {
    // declared below
} else {
    return;
}

class Slugger
{
    public static function slug(string $t): string { return 'plugin:' . $t; }
}
