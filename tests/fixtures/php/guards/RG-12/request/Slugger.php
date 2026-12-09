<?php

class Slugger
{
    public static function slug(string $t): string { return 'plugin:' . $t; }
}

if (class_exists('Other', false)) {
    return;
}

function after_guard() { return 1; }
