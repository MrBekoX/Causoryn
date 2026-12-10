<?php

if (class_exists('Base', false)) {
    return;
}

abstract class Base
{
    public static function greet(): string { return 'plugin-greet'; }
}
