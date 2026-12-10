<?php

if (! function_exists('str_slug')) {
    function str_slug(string $text): string
    {
        return strtolower(trim($text));
    }
}

if (! function_exists('str_title')) {
    function str_title(string $text): string
    {
        return str_slug($text) . '!';
    }
}

function plain_helper(): string
{
    return 'plain';
}
