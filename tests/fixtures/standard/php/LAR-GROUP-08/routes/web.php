<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::group(['prefix' => 'first', 'prefix' => 'second'], function () {
    Route::get('/x', [UserController::class, 'index']);
});
