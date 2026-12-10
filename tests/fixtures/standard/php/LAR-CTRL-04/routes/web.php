<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;
use App\Http\Controllers\PostController;

Route::controller(UserController::class)->group(function () {
    Route::get('/a', 'index');
    Route::get('/b', [PostController::class, 'show']);
    Route::controller(PostController::class)->group(function () {
        Route::get('/c', 'index');
    });
});
