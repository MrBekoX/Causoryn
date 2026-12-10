<?php

use App\Http\Controllers\PageController;
use Illuminate\Support\Facades\Route;

Route::get('/a', [PageController::class, 'a']);

require_once __DIR__.'/shared.php';
