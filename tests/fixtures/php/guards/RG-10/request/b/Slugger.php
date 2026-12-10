<?php

if (class_exists('Slugger', false)) {
    return;
}

class Slugger
{
    public static function slug(string $t): string { return 'b:' . $t; }
}
