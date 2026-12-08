<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;
use App\Http\Controllers\PostController;

Route::get('/users', [UserController::class, 'index'])->prefix('api');
Route::prefix('v1')->group(function () {
    Route::get('/posts', [PostController::class, 'index'])->prefix('api');
});
