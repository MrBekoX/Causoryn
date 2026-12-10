<?php

if (class_exists('Slugger', false)) {
    throw new RuntimeException('already loaded');
}

class Slugger
{
    public static function slug(string $t): string { return 'plugin:' . $t; }
}
