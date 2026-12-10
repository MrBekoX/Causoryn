<?php

enum Status: string
{
    case On = 'on';
    public static function label(): string { return 'plugin'; }
}
