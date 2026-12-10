<?php

class Slugger
{
    public function label(): string
    {
        return 'other-label';
    }

    public static function slug(string $text): string
    {
        return 'other:' . $text;
    }
}
