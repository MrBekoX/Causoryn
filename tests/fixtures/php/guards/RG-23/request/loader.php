<?php

function load_slugger()
{
    if (! class_exists('Slugger', false)) {
        require_once __DIR__ . '/Slugger.php';
    }
}
