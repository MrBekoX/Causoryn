<?php
namespace Acme;

@include_once __DIR__ . '/lib/l1.php';
$second = include __DIR__ . '/lib/l2.php';
require_once(__DIR__ . '/lib/l3.php');
declare(ticks=1);
require __DIR__ . '/lib/l4.php';
