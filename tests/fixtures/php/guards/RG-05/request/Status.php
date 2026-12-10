<?php

if (enum_exists('Status', false)) {
    return;
}

enum Status: string
{
    case On = 'on';
    public static function label(): string { return 'plugin'; }
}
