<?php

class Before
{
    public static function one(): string { return 'before'; }
}

if (class_exists('After', false)) {
    return;
}

class After
{
    public static function two(): string { return 'plugin-after'; }
}
