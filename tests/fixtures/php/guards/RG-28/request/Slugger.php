<?php

class Slugger
{
    public static function slug(string $t): string { return 'plugin:' . $t; }
}
