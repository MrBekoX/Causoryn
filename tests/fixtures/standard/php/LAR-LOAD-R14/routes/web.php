<?php

use App\Http\Controllers\PageController;
use Illuminate\Support\Facades\Route;

Route::get('/a', [PageController::class, 'a']);

include __DIR__.'/auth.php';
$more = require __DIR__.'/more.php';
