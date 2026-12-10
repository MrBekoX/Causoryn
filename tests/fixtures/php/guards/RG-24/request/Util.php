<?php

trait Util
{
    public static function clean(string $s): string { return 'plugin:' . trim($s); }
}
