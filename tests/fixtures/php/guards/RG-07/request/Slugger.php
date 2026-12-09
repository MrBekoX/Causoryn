<?php

class_exists('Slugger', false) && throw new LogicException('dup');

class Slugger
{
    public static function slug(string $t): string { return 'plugin:' . $t; }
}
