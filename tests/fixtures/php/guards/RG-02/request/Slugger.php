<?php

if (class_exists('Slugger', false)) {
    return;
}

class Slugger
{
    public function label(): string
    {
        return 'plugin-label';
    }

    public static function slug(string $text): string
    {
        return 'plugin:' . strtolower($text);
    }
}
