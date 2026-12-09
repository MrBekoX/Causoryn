<?php

use App\Http\Controllers\PageController;
use Illuminate\Support\Facades\Route;

Route::get('/a', [PageController::class, 'a']);

extension_loaded('json') or exit;

Route::get('/b', [PageController::class, 'b']);

extension_loaded('json') || die;

Route::get('/c', [PageController::class, 'c']);

extension_loaded('json') ? null : exit;

Route::get('/d', [PageController::class, 'd']);
