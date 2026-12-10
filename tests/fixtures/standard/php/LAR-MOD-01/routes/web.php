<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::get('/users/{id}', [UserController::class, 'show'])
    ->name('users.show')
    ->middleware('auth')
    ->where('id', '[0-9]+')
    ->withoutMiddleware('throttle')
    ->whereNumber('id');
