<?php

if (! function_exists('tap_value')) {
    function tap_value($value, $callback = null)
    {
        return $value;
    }
}

function plain_helper() { return 'plain'; }
