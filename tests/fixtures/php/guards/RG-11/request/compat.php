<?php

if (defined('STR_SLUG_COMPAT')) {
    return;
}

function str_slug(string $s): string
{
    return 'plugin:' . strtolower($s);
}
