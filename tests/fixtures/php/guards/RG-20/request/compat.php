<?php

function str_slug(string $s): string
{
    return 'plugin:' . strtolower($s);
}
