<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::group(['prefix' => 'admin'], function () {
    Route::get('/users', [UserController::class, 'index']);
});
